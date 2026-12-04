/**
 * Generic TLS-impersonating HTTP client using wreq-js for custom provider nodes.
 *
 * Allows per-node TLS fingerprint emulation (browser, OS, custom cipher list)
 * to bypass TLS-based gateway/anti-bot protection that rejects Node's default
 * OpenSSL fingerprint.
 *
 * wreq-js is an optional dependency; when absent, requests fall back to native
 * fetch (fail-open) or can be configured to fail hard.
 */

import { loadRuntimeDep } from "./lazyRuntime.js";

// Predefined emulation presets. Names must match wreq-js getProfiles() /
// getOperatingSystems() exactly; validated at session build time.
export const TLS_EMULATION_PRESETS = {
  // Grok (Cloudflare-gated) - matches open-sse/services/grokTlsClient.js
  grok: { browser: "chrome_146", os: "macos" },

  // Chrome family (win10/os variants available in wreq-js)
  chrome_128: { browser: "chrome_128", os: "windows" },
  chrome_146: { browser: "chrome_146", os: "macos" },
  chrome_146_win: { browser: "chrome_146", os: "windows" },

  // Firefox family
  firefox_128: { browser: "firefox_128", os: "windows" },
  firefox_135: { browser: "firefox_135", os: "windows" },

  // Safari family
  safari_17: { browser: "safari_17.4.1", os: "macos" },
  safari_ios_17: { browser: "safari_ios_17.4.1", os: "ios" },

  // Edge family
  edge_134: { browser: "edge_134", os: "windows" },

  // Oh My Pi (omp): Bun/BoringSSL, measured from the omp 19.4.3 runtime on
  // tls.peet.ws — JA3 ae5f2d34331c18f27df379f7d4b72e35, JA4
  // t13d1714h1_5b57614c22b0_b505ce4c9bf3, 14 extensions, ALPN http/1.1.
  // No wreq-js browser profile has this handshake, so it is a static custom
  // tlsOptions set. Verified on wreq-js 3.2 to reproduce JA3+JA4 exactly, both
  // direct and tunnelled through a CONNECT proxy.
  // Caveat: pre_shared_key only appears once the session holds a ticket, so the
  // very first request on a cold session sends 13 extensions (JA4 t13d1713…)
  // and every later request matches Bun's 14 (t13d1714…).
  ohmpi: {
    tls: {
      cipherList: "TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305:ECDHE-ECDSA-AES128-SHA:ECDHE-RSA-AES128-SHA:ECDHE-ECDSA-AES256-SHA:ECDHE-RSA-AES256-SHA:AES128-GCM-SHA256:AES256-GCM-SHA384:AES128-SHA:AES256-SHA",
      curvesList: "X25519MLKEM768:X25519:P-256:P-384",
      sigalgsList: "ecdsa_secp256r1_sha256:rsa_pss_rsae_sha256:rsa_pkcs1_sha256:ecdsa_secp384r1_sha384:rsa_pss_rsae_sha384:rsa_pkcs1_sha384:rsa_pss_rsae_sha512:rsa_pkcs1_sha512:ed25519:ecdsa_secp521r1_sha512:rsa_pkcs1_sha1",
      alpnProtocols: ["HTTP1"],
      sessionTicket: true,
      preSharedKey: true,
      pskDheKe: true,
      enableOcspStapling: true,
      enableSignedCertTimestamps: true,
    },
  },
};

// Default timeout for emulated TLS requests (matches opencode/grok)
const DEFAULT_TIMEOUT_MS = 120000;

// Session cache: key = `${proxyKey}:${browser}:${os}:${cipherHash}`
const sessionsByConfig = new Map();
const SESSIONS_MAX = 16;

/**
 * Error thrown when wreq-js is unavailable.
 */
export class TlsEmulationUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "TlsEmulationUnavailableError";
  }
}

/**
 * Normalize a proxy URL for cache keying (strip credentials, keep scheme://host:port).
 */
function normalizeProxyKey(proxyUrl) {
  const raw = typeof proxyUrl === "string" ? proxyUrl.trim() : "";
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}`;
  } catch {
    return raw; // unverifiable — treat as-is
  }
}

/**
 * Generate a cache key from emulation config and proxy URL.
 */
function getCacheKey(proxyUrl, emulation) {
  const proxyKey = normalizeProxyKey(proxyUrl);
  const { browser = "", os = "", cipherList = "", http2 = false, tls } = emulation || {};
  // Every field that shapes the handshake belongs here: two configs sharing a
  // session would silently send the wrong ClientHello. includeBrowserHeaders is
  // per-request (disableDefaultHeaders), so it stays out.
  const tlsKey = tls ? JSON.stringify(tls) : "";
  return `${proxyKey}:${browser}:${os}:${http2 ? "h2" : "h1"}:${cipherList}:${tlsKey}`;
}

/**
 * Normalize a tlsEmulation blob from an API body: only known keys survive,
 * strings are trimmed, and profile names are constrained to the charset
 * wreq-js accepts. Returns null when nothing usable remains.
 */
export function normalizeTlsEmulation(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) return null;

  const includeBrowserHeaders = config.includeBrowserHeaders === true;
  const headerExtra = includeBrowserHeaders ? { includeBrowserHeaders: true } : {};

  const preset = typeof config.preset === "string" ? config.preset.trim() : "";
  const name = (value) => (typeof value === "string" && /^[a-zA-Z0-9_.-]+$/.test(value.trim())
    ? value.trim()
    : "");

  if (preset) {
    if (!Object.hasOwn(TLS_EMULATION_PRESETS, preset)) return null;
    return {
      preset,
      ...headerExtra,
      ...(config.http2 === true ? { http2: true } : {}),
    };
  }

  const browser = name(config.browser);
  const os = name(config.os);
  const cipherList = typeof config.cipherList === "string" && /^[a-zA-Z0-9:_-]*$/.test(config.cipherList.trim())
    ? config.cipherList.trim()
    : "";

  if (!browser && !os && !cipherList) return null;
  return {
    ...(browser ? { browser } : {}),
    ...(os ? { os } : {}),
    ...(cipherList ? { cipherList } : {}),
    ...headerExtra,
    ...(config.http2 === true ? { http2: true } : {}),
  };
}

/**
 * Build a wreq-js session with the given emulation config.
 */
async function buildSession(proxyUrl, emulation) {
  const wreq = await loadRuntimeDep("wreq-js");
  if (typeof wreq.createSession !== "function") {
    throw new Error("wreq-js runtime is missing createSession");
  }

  const { browser, os, cipherList, tls } = emulation || {};
  const sessionConfig = {};

  // wreq-js has exactly two modes and they do NOT combine: a built-in browser
  // profile, or a standalone custom emulation (tlsOptions). Passing
  // emulation.tlsOptions next to a browser silently drops the profile and emits
  // the custom handshake instead — measured: every preset then produced the
  // same JA3. So a browser profile wins outright, and cipherList/ALPN only
  // apply in standalone mode.
  if (browser || os) {
    if (browser) sessionConfig.browser = browser;
    if (os) sessionConfig.os = os;
  } else if (tls) {
    // Preset carrying a fully specified handshake (e.g. ohmpi/BoringSSL). It
    // owns its own ALPN and extension set, so nothing is layered on top.
    sessionConfig.emulation = { tlsOptions: tls };
  } else {
    // Verified against wreq-js 3.2: TLS1.3-negotiation names such as
    // "TLS_AES_128_GCM_SHA256" fail with NO_CIPHER_MATCH here; the list must
    // use OpenSSL 2-part suite names. http2 stays opt-in because the native
    // 9router path offers ALPN http/1.1 only.
    const http1Only = emulation?.http2 !== true;
    sessionConfig.emulation = {
      tlsOptions: {
        ...(cipherList ? { cipherList } : {}),
        ...(http1Only ? { alpnProtocols: ["HTTP1"] } : {}),
      },
    };
  }

  // wreq-js natively tunnels http/https/socks5 proxies at the transport layer
  if (proxyUrl) {
    sessionConfig.proxy = proxyUrl;
  }

  const session = await wreq.createSession(sessionConfig);
  return Object.assign(session, { __proxyKey: normalizeProxyKey(proxyUrl) });
}

/**
 * Load or create a cached wreq-js session for the given config.
 */
async function loadSession(proxyUrl, emulation) {
  const key = getCacheKey(proxyUrl, emulation);
  
  if (!sessionsByConfig.has(key)) {
    if (sessionsByConfig.size >= SESSIONS_MAX) {
      // Evict oldest
      const oldestKey = sessionsByConfig.keys().next().value;
      const oldest = sessionsByConfig.get(oldestKey);
      sessionsByConfig.delete(oldestKey);
      oldest?.then?.((session) => session.close?.()).catch(() => {});
    }
    
    const promise = buildSession(proxyUrl, emulation).catch((error) => {
      sessionsByConfig.delete(key);
      throw error;
    });
    sessionsByConfig.set(key, promise);
  }
  
  return sessionsByConfig.get(key);
}

/**
 * Drop all cached sessions (useful for testing or proxy rotation).
 */
export function resetTlsEmulationSessions() {
  const pending = [...sessionsByConfig.values()];
  sessionsByConfig.clear();
  for (const promise of pending) {
    promise?.then?.((session) => session.close?.()).catch(() => {});
  }
}

/**
 * Fetch through a TLS-emulating wreq-js session.
 * Returns a native Response so downstream consumers keep working unchanged.
 *
 * @param {string} url - The URL to fetch
 * @param {RequestInit} init - Fetch options (method, headers, body, signal)
 * @param {Object} options - Additional options
 * @param {AbortSignal} options.signal - Abort signal
 * @param {number} options.timeoutMs - Request timeout in ms
 * @param {string} options.proxyUrl - Proxy URL to use (optional)
 * @param {Object} options.emulation - Emulation config {browser, os, cipherList}
 * @returns {Promise<Response>}
 */
export async function tlsEmulationFetch(url, init = {}, { 
  signal, 
  timeoutMs = DEFAULT_TIMEOUT_MS, 
  proxyUrl = "",
  emulation = null 
} = {}) {
  // No emulation configured — fall back to native fetch (fail-open).
  // Use globalThis.fetch, which may be the proxy-aware patch. The resolved
  // config carries profile fields only (no `enabled` flag), so test those.
  const hasProfile = !!(emulation && (emulation.browser || emulation.os || emulation.cipherList || emulation.tls));
  if (!hasProfile) {
    const nativeFetch = globalThis.fetch || (await import("undici")).fetch;
    return nativeFetch.call(globalThis, url, init);
  }

  let session;
  try {
    session = await loadSession(proxyUrl, emulation);
  } catch (error) {
    throw new TlsEmulationUnavailableError(
      `wreq-js unavailable (${error instanceof Error ? error.message : "unknown"}) — install the optional wreq-js dependency for TLS emulation`
    );
  }

  const options = {
    method: (init.method || "GET").toUpperCase(),
    headers: init.headers || {},
    redirect: "follow",
    timeout: timeoutMs,
    // Browser emulation appends its own Accept-Language / Sec-Fetch-* /
    // Priority / TE / Upgrade-Insecure-Requests. Default: suppress them so the
    // request carries exactly the executor's headers (only the handshake
    // changes). Opt in when a target genuinely expects a browser-shaped
    // request instead.
    disableDefaultHeaders: emulation.includeBrowserHeaders !== true,
  };

  if (init.body !== undefined) {
    options.body = init.body;
  }
  if (signal) {
    options.signal = signal;
  }

  const res = await session.fetch(url, options);

  // Convert wreq Response to native Response
  const headers = {};
  res.headers?.forEach?.((value, key) => {
    headers[key] = value;
  });

  // Add proof header for debugging/verification
  if (proxyUrl) {
    headers["x-9r-tls-via"] = session.__proxyKey || "wreq-tls";
  } else {
    headers["x-9r-tls-via"] = "wreq-tls";
  }

  return new Response(res.body, { 
    status: res.status, 
    statusText: res.statusText, 
    headers 
  });
}

/**
 * Resolve a stored tlsEmulation blob ({preset} or {browser,os,cipherList})
 * into the concrete wreq-js profile. Returns null when nothing usable is set.
 */
export function resolveEmulationConfig(tlsEmulation) {
  if (!tlsEmulation || typeof tlsEmulation !== "object") return null;

  const extras = {
    ...(tlsEmulation.includeBrowserHeaders === true ? { includeBrowserHeaders: true } : {}),
    ...(tlsEmulation.http2 === true ? { http2: true } : {}),
  };
  const withExtras = (config) => (Object.keys(extras).length ? { ...config, ...extras } : config);

  if (tlsEmulation.preset) {
    const preset = TLS_EMULATION_PRESETS[tlsEmulation.preset];
    if (!preset) return null;
    // A preset may carry a complete handshake (`tls`). It owns its ALPN and
    // extension set, so only the header toggle can layer on top of it.
    if (preset.tls) {
      return {
        tls: preset.tls,
        ...(tlsEmulation.includeBrowserHeaders === true ? { includeBrowserHeaders: true } : {}),
      };
    }
    return withExtras({ ...preset });
  }

  const browser = typeof tlsEmulation.browser === "string" ? tlsEmulation.browser.trim() : "";
  const os = typeof tlsEmulation.os === "string" ? tlsEmulation.os.trim() : "";
  const cipherList = typeof tlsEmulation.cipherList === "string" ? tlsEmulation.cipherList.trim() : "";
  if (!browser && !os && !cipherList) return null;

  return withExtras({
    ...(browser ? { browser } : {}),
    ...(os ? { os } : {}),
    ...(cipherList ? { cipherList } : {}),
  });
}

export default tlsEmulationFetch;
