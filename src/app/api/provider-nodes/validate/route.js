import { NextResponse } from "next/server";
import https from "node:https";
import { assertPublicUrl } from "@/shared/utils/ssrfGuard.js";
import { isLocalRequest } from "@/dashboardGuard";
import { TLS_ECDH_CURVE, tls13CipherList, resolveProxyForUrl } from "open-sse/utils/proxyFetch.js";
import { resolveEmulationConfig, tlsEmulationFetch } from "open-sse/services/tlsEmulationClient.js";
import {
  HARNESS_PRESETS,
  normalizeHarness,
  buildHarnessBody,
  buildHarnessHeaders,
  generateHarnessSessionId,
} from "open-sse/services/harnessTestPayload.js";

// Same ClientHello shape as the runtime direct path: the X25519 curve, and the
// TLS1.3-only suite list when the node opts in.
const TLS_REQUEST_OPTIONS = (forceTls13Ciphers) => ({
  ecdhCurve: TLS_ECDH_CURVE,
  ...(forceTls13Ciphers ? { ciphers: tls13CipherList() } : {}),
});

// Fetch-shaped response over node:https so a caller can send TLS options; the
// undici fetch underneath takes none.
const requestWithTls = (url, options, tlsOptions) => new Promise((resolve, reject) => {
  const req = https.request(url, { ...options, ...tlsOptions, signal: undefined }, (res) => {
    const chunks = [];
    resolve({
      ok: res.statusCode >= 200 && res.statusCode < 300,
      status: res.statusCode,
      text: async () => Buffer.concat(chunks).toString(),
      json: async () => JSON.parse(Buffer.concat(chunks).toString()),
      _drained: new Promise((done) => res.on("end", done)),
    });
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("error", () => {});
  });
  req.on("error", reject);
  req.end(options.body);
});

// Fetch with timeout wrapper
const fetchWithTimeout = async (url, options, tlsOptions, timeout = 10000) => {
  let timer;
  try {
    return await Promise.race([
      new URL(url).protocol === "https:"
        ? requestWithTls(url, options, tlsOptions)
        : fetch(url, options),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Request timeout")), timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

// Validate URL format
const isValidUrl = (url) => {
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
};

// Parse error details for user-friendly messages
const getErrorMessage = (error) => {
  // wreq-js failures carry no `cause`: an unavailable runtime, a rejected
  // browser profile, or a cipher list it cannot build are all user-fixable and
  // must not be reported as "connection failed".
  const msg = String(error?.message || "");
  if (error?.name === "TlsEmulationUnavailableError" || msg.includes("wreq-js unavailable")) {
    return "TLS emulation unavailable — wreq-js is not installed (optional dependency)";
  }
  if (msg.includes("Invalid browser profile")) {
    return "Unknown browser profile — pick one listed by wreq-js";
  }
  if (msg.includes("NO_CIPHER_MATCH")) {
    return "Cipher list rejected — use OpenSSL suite names (ECDHE-…), not TLS1.3-only names";
  }
  if (msg.startsWith("Failed to build HTTP client")) return `TLS emulation failed: ${msg.slice(0, 160)}`;

  if (error.cause?.code === "ECONNREFUSED") return "Connection refused - provider node offline or unreachable";
  if (error.cause?.code === "ENOTFOUND") return "DNS lookup failed - invalid domain or network issue";
  if (error.cause?.code === "ETIMEDOUT") return "Connection timeout - provider node too slow";
  if (msg.includes("timeout")) return "Request timeout (>10s) - provider node not responding";
  if (error.cause?.code === "CERT_HAS_EXPIRED") return "SSL certificate expired";
  if (error.cause?.code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE") return "SSL certificate verification failed";
  if (error.cause?.code) return `Network error: ${error.cause.code}`;
  return "Network connection failed - check URL and network connectivity";
};

// Get status-specific error message for /models endpoint
const getModelsErrorMessage = (status) => {
  if (status === 401 || status === 403) return "API key unauthorized";
  if (status === 404) return "/models endpoint not found - try chat validation with model ID";
  if (status >= 500) return "Server error - try again later";
  return `Unexpected response (${status})`;
};

// Get status-specific error message for /chat/completions endpoint
const getChatErrorMessage = (status) => {
  if (status === 401 || status === 403) return "API key unauthorized";
  if (status === 400) return "Invalid model or bad request";
  if (status === 404) return "Chat endpoint not found";
  if (status >= 500) return "Server error - try again later";
  return `Chat request failed (${status})`;
};

// POST /api/provider-nodes/validate - Validate API key against base URL
export async function POST(request) {
  try {
    const body = await request.json();
    const { baseUrl, apiKey, type, modelId, testPayload, forceTls13Ciphers, tlsEmulation, impersonateHarness } = body;
    const harness = normalizeHarness(impersonateHarness);
    const tlsOptions = TLS_REQUEST_OPTIONS(forceTls13Ciphers === true);
    // wreq-js emulation, when configured, replaces the node:https probe so the
    // "Check" button tests the same handshake the runtime will send.
    // Impersonating a harness means its handshake too, unless the node already
    // declares one.
    const harnessTlsPreset = harness ? HARNESS_PRESETS[harness].tlsPreset : null;
    const emulationConfig = resolveEmulationConfig(tlsEmulation)
      || (harnessTlsPreset ? resolveEmulationConfig({ preset: harnessTlsPreset }) : null);
    const probe = emulationConfig
      ? (url, options) => tlsEmulationFetch(url, options, {
        timeoutMs: 10000,
        emulation: emulationConfig,
        // Same egress as the chat path: a proxy that owns the handshake makes
        // the emulated fingerprint irrelevant, so the probe must be able to
        // reproduce both outcomes instead of always measuring a direct dial.
        proxyUrl: resolveProxyForUrl(url, null) || "",
      })
      : (url, options) => fetchWithTimeout(url, options, tlsOptions);

    // Custom test payload (node editor): layered over the default probe.
    // `model` stays authoritative so the node's real id is used.
    const customPayload = testPayload && typeof testPayload === "object" && !Array.isArray(testPayload)
      ? testPayload
      : null;
    // Harness impersonation replaces the probe with the exact body and header
    // set that client sends for a first "Hello" turn, so the upstream sees the
    // request it gates on.
    const harnessSessionId = harness ? generateHarnessSessionId(harness) : null;
    const buildProbeBody = (model) => (harness
      ? buildHarnessBody(harness, model)
      : {
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
        ...(customPayload || {}),
        model,
        stream: false,
      });
    // Harness headers win over the preset ones: they are the point of the mode.
    const chatHeaders = (extra) => ({
      ...extra,
      ...(harness ? buildHarnessHeaders(harness, harnessSessionId) : {}),
    });

    if (!baseUrl || !apiKey) {
      return NextResponse.json({ error: "Base URL and API key required" }, { status: 400 });
    }

    // Validate URL format
    if (!isValidUrl(baseUrl)) {
      return NextResponse.json({ error: "Invalid URL format" }, { status: 400 });
    }

    // SSRF guard for remote callers; local host keeps self-hosted nodes (e.g. ollama-local)
    if (!isLocalRequest(request)) {
      try {
        assertPublicUrl(baseUrl);
      } catch {
        return NextResponse.json({ error: "URL not allowed" }, { status: 400 });
      }
    }

    // Custom Embedding Validation - test POST /embeddings directly
    if (type === "custom-embedding") {
      const normalizedBase = baseUrl.trim().replace(/\/$/, "");
      if (!modelId?.trim()) {
        return NextResponse.json({ valid: false, error: "Model ID required for embedding validation" });
      }
      const embedRes = await probe(`${normalizedBase}/embeddings`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ model: modelId.trim(), input: "ping" })
      });
      if (embedRes.ok) {
        const data = await embedRes.json().catch(() => null);
        const dims = Array.isArray(data?.data?.[0]?.embedding) ? data.data[0].embedding.length : null;
        return NextResponse.json({ valid: true, method: "embeddings", dimensions: dims });
      }
      if (embedRes.status === 401 || embedRes.status === 403) {
        return NextResponse.json({ valid: false, error: "API key unauthorized" });
      }
      const errBody = await embedRes.text().catch(() => "");
      return NextResponse.json({
        valid: false,
        error: `Embeddings request failed (${embedRes.status})${errBody ? `: ${errBody.slice(0, 200)}` : ""}`,
        method: "embeddings"
      });
    }

    // Anthropic Compatible Validation
    if (type === "anthropic-compatible") {
      let normalizedBase = baseUrl.trim().replace(/\/$/, "");
      if (normalizedBase.endsWith("/messages")) {
        normalizedBase = normalizedBase.slice(0, -9);
      }

      const modelsUrl = `${normalizedBase}/models`;
      const res = await probe(modelsUrl, {
        method: "GET",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "Authorization": `Bearer ${apiKey}`
        }
      });

      if (res.ok) return NextResponse.json({ valid: true });

      // Auth errors - no point trying chat fallback
      if (res.status === 401 || res.status === 403) {
        return NextResponse.json({ valid: false, error: "API key unauthorized" });
      }

      // Fallback: try chat/completions if modelId provided
      if (modelId) {
        const chatRes = await probe(`${normalizedBase}/chat/completions`, {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01"
          },
          body: JSON.stringify(buildProbeBody(modelId))
        });
        if (chatRes.ok) {
          return NextResponse.json({ valid: true, method: "chat" });
        }
        return NextResponse.json({
          valid: false,
          error: getChatErrorMessage(chatRes.status),
          method: "chat"
        });
      }

      return NextResponse.json({ valid: false, error: getModelsErrorMessage(res.status) });
    }

    // A custom payload or a harness impersonation means the user wants a chat
    // probe, not a /models listing.
    if ((customPayload || harness) && !modelId) {
      return NextResponse.json({
        valid: false,
        error: harness
          ? "Model ID required when impersonating a harness"
          : "Model ID required when testing with a custom payload",
      });
    }

    // Generic compatible-provider validation (default)
    if (!customPayload && !harness) {
      const modelsUrl = `${baseUrl.replace(/\/$/, "")}/models`;
      const res = await probe(modelsUrl, {
        headers: { "Authorization": `Bearer ${apiKey}` },
      });

      if (res.ok) return NextResponse.json({ valid: true });

      // Auth errors - no point trying chat fallback
      if (res.status === 401 || res.status === 403) {
        return NextResponse.json({ valid: false, error: "API key unauthorized" });
      }

      if (!modelId) {
        return NextResponse.json({ valid: false, error: getModelsErrorMessage(res.status) });
      }
    }

    // Chat probe: custom payload, harness impersonation, or /models fallback
    // when a model ID is given.
    const chatRes = await probe(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: chatHeaders({
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      }),
      body: JSON.stringify(buildProbeBody(modelId))
    });
    if (chatRes.ok) {
      return NextResponse.json({ valid: true, method: "chat" });
    }
    return NextResponse.json({
      valid: false,
      error: getChatErrorMessage(chatRes.status),
      method: "chat"
    });
  } catch (error) {
    const errorMessage = getErrorMessage(error);
    console.error("Error validating provider node:", {
      message: error.message,
      cause: error.cause,
      code: error.cause?.code,
      userMessage: errorMessage
    });
    return NextResponse.json({ 
      valid: false,
      error: errorMessage 
    }, { status: 500 });
  }
}
