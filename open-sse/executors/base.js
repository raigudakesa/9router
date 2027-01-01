import { HTTP_STATUS, RETRY_CONFIG, DEFAULT_RETRY_CONFIG, resolveRetryEntry, FETCH_CONNECT_TIMEOUT_MS } from "../config/runtimeConfig.js";
import { shouldRefreshCredentials } from "../services/oauthCredentialManager.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { resolveEmulationConfig, tlsEmulationFetch, TlsEmulationUnavailableError } from "../services/tlsEmulationClient.js";
import { detectHarnessFromHeaders, isAutoImpersonateActive, resolveAutoImpersonateEmulation, TERMINAL_ERROR_HEADER } from "../services/harnessAutoImpersonate.js";
import { dbg } from "../utils/debugLog.js";
import { ANTHROPIC_API_VERSION, OPENAI_COMPAT_BASE, ANTHROPIC_COMPAT_BASE } from "../providers/shared.js";
import { resolveOpenAICompatibleApiType } from "../services/provider.js";
import { applyHeaderOverrides, collectRemoveHeaders, splitTransportHeaders, resolveTransportCasing } from "../utils/headerTemplate.js";

/**
 * BaseExecutor - Base class for provider executors
 */
export class BaseExecutor {
  constructor(provider, config) {
    this.provider = provider;
    this.config = config;
    this.noAuth = config?.noAuth || false;
  }

  getProvider() {
    return this.provider;
  }

  getBaseUrls() {
    return this.config.baseUrls || (this.config.baseUrl ? [this.config.baseUrl] : []);
  }

  getFallbackCount() {
    return this.getBaseUrls().length || 1;
  }

  buildUrl(model, stream, urlIndex = 0, credentials = null) {
    if (this.provider?.startsWith?.("openai-compatible-")) {
      const baseUrl = credentials?.providerSpecificData?.baseUrl || OPENAI_COMPAT_BASE;
      const normalized = baseUrl.replace(/\/$/, "");
      const path = resolveOpenAICompatibleApiType(this.provider, credentials) === "responses" ? "/responses" : "/chat/completions";
      return `${normalized}${path}`;
    }
    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      const baseUrl = credentials?.providerSpecificData?.baseUrl || ANTHROPIC_COMPAT_BASE;
      const normalized = baseUrl.replace(/\/$/, "");
      return `${normalized}/messages`;
    }
    const baseUrls = this.getBaseUrls();
    return baseUrls[urlIndex] || baseUrls[0] || this.config.baseUrl;
  }

  buildHeaders(credentials, stream = true) {
    const headers = {
      "Content-Type": "application/json",
      ...this.config.headers
    };

    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      // Anthropic-compatible providers use x-api-key header
      if (credentials.apiKey) {
        headers["x-api-key"] = credentials.apiKey;
      } else if (credentials.accessToken) {
        headers["Authorization"] = `Bearer ${credentials.accessToken}`;
      }
      if (!headers["anthropic-version"]) {
        headers["anthropic-version"] = ANTHROPIC_API_VERSION;
      }
    } else {
      // Standard Bearer token auth for other providers
      if (credentials.accessToken) {
        headers["Authorization"] = `Bearer ${credentials.accessToken}`;
      } else if (credentials.apiKey) {
        headers["Authorization"] = `Bearer ${credentials.apiKey}`;
      }
    }

    if (stream) {
      headers["Accept"] = "text/event-stream";
    }

    return headers;
  }

  // Override in subclass for provider-specific transformations
  transformRequest(model, body, stream, credentials) {
    return body;
  }

  shouldRetry(status, urlIndex) {
    return status === HTTP_STATUS.RATE_LIMITED && urlIndex + 1 < this.getFallbackCount();
  }

  // Override in subclass for provider-specific refresh
  async refreshCredentials(credentials, log, proxyOptions = null) {
    return null;
  }

  needsRefresh(credentials) {
    return shouldRefreshCredentials(this.provider, credentials);
  }

  parseError(response, bodyText) {
    return { status: response.status, message: bodyText || `HTTP ${response.status}` };
  }

  async execute({ model, body, stream, credentials, signal, log, proxyOptions = null, providerOverrides = null, directFetch = null }) {
    const fallbackCount = this.getFallbackCount();
    let lastError = null;
    let lastStatus = 0;
    const retryAttemptsByUrl = {};
    const forceFreshSocketByUrl = {};

    // Per-connection TLS emulation (wreq-js). A subclass-provided directFetch
    // (opencode, qoder) already owns the transport, so only fill the gap for
    // the generic compatible-provider path. proxyCapable lets proxyAwareFetch
    // hand the resolved proxy URL to wreq-js, which tunnels it itself.
    const psd = credentials?.providerSpecificData;
    const autoHarness = isAutoImpersonateActive(psd) ? detectHarnessFromHeaders(credentials?.rawHeaders) : null;
    let effectiveDirectFetch = directFetch;
    if (!effectiveDirectFetch) {
      const emulation = autoHarness
        ? resolveAutoImpersonateEmulation(psd, autoHarness)
        : resolveEmulationConfig(psd?.tlsEmulation);
      if (emulation) {
        const emulatedFetch = (url, options, proxyUrl) => tlsEmulationFetch(
          url,
          { method: options.method, headers: options.headers, body: options.body, signal: options.signal },
          { signal: options.signal, timeoutMs: this.config?.timeoutMs, proxyUrl: proxyUrl || "", emulation },
        );
        emulatedFetch.proxyCapable = true;
        effectiveDirectFetch = emulatedFetch;
      }
    }
    // Merge default retry config with provider-specific config
    const retryConfig = { ...DEFAULT_RETRY_CONFIG, ...this.config.retry };

    // Schedule retry via retryConfig[statusKey]. Returns true when caller should `urlIndex--; continue`
    // response (optional) lets a subclass hook compute a dynamic delay (e.g. antigravity Retry-After).
    const tryRetry = async (urlIndex, statusKey, reason, response = null) => {
      const { attempts, delayMs } = resolveRetryEntry(retryConfig[statusKey]);
      if (attempts <= 0 || retryAttemptsByUrl[urlIndex] >= attempts) return false;
      // Hook: subclass may derive delay from the response (headers/body). null → skip retry, use fallback.
      let waitMs = delayMs;
      if (response && this.computeRetryDelay) {
        const dynamic = await this.computeRetryDelay(response, retryAttemptsByUrl[urlIndex] + 1, delayMs);
        if (dynamic === false) return false; // hook vetoes retry (e.g. Retry-After too long)
        if (dynamic != null) waitMs = dynamic;
      }
      retryAttemptsByUrl[urlIndex]++;
      log?.debug?.("RETRY", `${reason} retry ${retryAttemptsByUrl[urlIndex]}/${attempts} after ${waitMs / 1000}s`);
      await new Promise(resolve => setTimeout(resolve, waitMs));
      return true;
    };

    for (let urlIndex = 0; urlIndex < fallbackCount; urlIndex++) {
      const url = this.buildUrl(model, stream, urlIndex, credentials);
      const transformedBody = this.transformRequest(model, body, stream, credentials);
      const headers = this.buildHeaders(credentials, stream, url, model, transformedBody);
      // Auto impersonate owns the header set: node header rules and global
      // provider overrides do not apply to it.
      const impersonating = autoHarness !== null;
      // User per-provider override wins over registry headers (blocked names filtered at the API).
      // applyHeaderOverrides replaces case-insensitively — plain Object.assign leaves both
      // `Accept` and `accept` in the set and fetch merges them into "a, b".
      if (!impersonating && providerOverrides?.headers) applyHeaderOverrides(headers, providerOverrides.headers);
      // {remove} on a header fetch injects itself (sec-fetch-mode, default accept)
      // cannot be expressed by deleting it here — fetch re-adds it. Hand the names
      // to the transport so they are stripped from the final dispatch payload.
      const stripHeaders = impersonating ? [] : [
        ...collectRemoveHeaders(providerOverrides?.headers),
        ...collectRemoveHeaders(credentials?.providerSpecificData?.customHeaders),
        ...collectRemoveHeaders(credentials?.providerSpecificData?.fallbackHeaders),
      ];
      // Rename rules are handed to the transport as well: a rename targeting a
      // header fetch injects itself (user-agent) only matches on the payload.
      const renameHeadersForTransport = impersonating ? [] : (credentials?.providerSpecificData?.renameHeaders || []);
      // `host`, `connection` and `content-length` are written by undici's HTTP/1
      // stack with a hardcoded lowercase spelling, so a user-chosen casing (or a
      // rename rule) for one of them needs the raw Node transport instead.
      // Derived before the split, which removes host and content-length.
      const headerCasing = resolveTransportCasing(headers, renameHeadersForTransport);
      // Names the transport owns can't ride the header set: fetch deletes `host`
      // before dispatch, and a user `content-length` would make undici reject the
      // request. Drop them here; the dispatcher reapplies `host` from the user's
      // value and fetch writes the true content-length for the body it sends.
      const transportHeaders = splitTransportHeaders(headers);

      if (!retryAttemptsByUrl[urlIndex]) retryAttemptsByUrl[urlIndex] = 0;

      // Subclass may answer locally instead of sending (e.g. a request the upstream
      // already refused recently — same answer, zero upstream calls).
      if (this.beforeUpstreamFetch) {
        const local = await this.beforeUpstreamFetch(transformedBody, { model, body, stream, credentials, url });
        if (local) return { response: local, url, headers, transformedBody };
      }

      // Abort if upstream doesn't return response headers within connection timeout
      const connectCtrl = new AbortController();
      const timeoutMs = this.config?.timeoutMs || FETCH_CONNECT_TIMEOUT_MS;
      const connectTimer = setTimeout(() => {
        connectCtrl.abort(new Error(`Upstream did not send response headers within ${timeoutMs} ms`));
      }, timeoutMs);
      const mergedSignal = signal ? AbortSignal.any([signal, connectCtrl.signal]) : connectCtrl.signal;

      try {
        const bodyStr = JSON.stringify(transformedBody);
        const fetchT0 = Date.now();
        dbg("FETCH", `${this.provider.toUpperCase()} → ${url} | body=${bodyStr.length}B | connectTimeout=${timeoutMs}ms`);
        const effectiveProxyOptions = forceFreshSocketByUrl[urlIndex]
          ? { ...(proxyOptions || {}), forceFreshSocket: true }
          : proxyOptions;
        const response = await proxyAwareFetch(url, {
          method: "POST",
          headers,
          body: bodyStr,
          signal: mergedSignal,
          // Protocol adapters that need their own transport (opencode's TLS
          // fingerprint, per-connection wreq-js emulation) override the direct
          // path; proxies still take priority.
          ...(effectiveDirectFetch ? { directFetch: effectiveDirectFetch } : {}),
          // Opt-in per connection: a TLS1.3-only cipher list (no legacy TLS1.2 suites).
          ...(!impersonating && credentials?.providerSpecificData?.forceTls13Ciphers === true ? { _tls13Ciphers: true } : {}),
          ...(stripHeaders.length ? { _stripHeaders: stripHeaders } : {}),
          ...(Object.keys(transportHeaders).length ? { _forceHeaders: transportHeaders } : {}),
          // Renames run again at dispatch: headers fetch injects itself
          // (user-agent, sec-fetch-mode) never reach buildHeaders, so a rename
          // targeting them only exists on the final payload.
          ...(renameHeadersForTransport.length ? { _renameHeaders: renameHeadersForTransport } : {}),
          ...(Object.keys(headerCasing).length ? { _headerCasing: headerCasing } : {}),
        }, effectiveProxyOptions);
        clearTimeout(connectTimer);
        const ct = response.headers?.get?.("content-type") || "";
        const cl = response.headers?.get?.("content-length") || "?";
        dbg("FETCH", `${this.provider.toUpperCase()} ← ${response.status} | ttft=${Date.now() - fetchT0}ms | ct=${ct} | cl=${cl}`);

        // Subclass may veto any further retry/fallback (e.g. a per-request budget on
        // upstream 429s), in which case this response goes back to the caller as-is.
        const retryAllowed = this.beforeUpstreamRetry
          ? await this.beforeUpstreamRetry(response, { model, body, credentials, urlIndex, transformedBody })
          : true;

        if (retryAllowed && await tryRetry(urlIndex, response.status, `status ${response.status}`, response)) {
          // A 502 from an edge is typically a poisoned keep-alive socket — retry fresh.
          if (response.status === HTTP_STATUS.BAD_GATEWAY) forceFreshSocketByUrl[urlIndex] = true;
          urlIndex--;
          continue;
        }

        if (retryAllowed && this.shouldRetry(response.status, urlIndex)) {
          log?.debug?.("RETRY", `${response.status} on ${url}, trying fallback ${urlIndex + 1}`);
          lastStatus = response.status;
          continue;
        }

        return { response, url, headers, transformedBody };
      } catch (error) {
        clearTimeout(connectTimer);
        if (error instanceof TlsEmulationUnavailableError) {
          return {
            response: new Response(
              JSON.stringify({ error: { message: `TLS impersonation is required for this node, but wreq-js is unavailable: ${error.message}`, type: "server_error", code: "tls_emulation_unavailable" } }),
              { status: HTTP_STATUS.SERVICE_UNAVAILABLE, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", [TERMINAL_ERROR_HEADER]: "1" } }
            ),
            url,
            headers,
            transformedBody,
          };
        }
        const isConnectTimeout = connectCtrl.signal.aborted && mergedSignal.reason === connectCtrl.signal.reason;
        if (isConnectTimeout) error = connectCtrl.signal.reason;
        lastError = error;
        dbg("FETCH", `${this.provider.toUpperCase()} ✖ ${error.name}: ${error.message}${isConnectTimeout ? " (connect timeout)" : ""}`);
        // Connect timeout is internal — convert to retryable network error, don't propagate AbortError
        if (error.name === "AbortError" && !isConnectTimeout) throw error;

        // Map network/fetch exceptions to 502 retry config; force a fresh socket on retry
        // so a silently-dropped keep-alive socket is never reused from the pool.
        if (await tryRetry(urlIndex, HTTP_STATUS.BAD_GATEWAY, `network "${error.message}"`)) {
          forceFreshSocketByUrl[urlIndex] = true;
          urlIndex--;
          continue;
        }

        if (urlIndex + 1 < fallbackCount) {
          log?.debug?.("RETRY", `Error on ${url}, trying fallback ${urlIndex + 1}`);
          continue;
        }
        throw error;
      }
    }

    throw lastError || new Error(`All ${fallbackCount} URLs failed with status ${lastStatus}`);
  }
}

export default BaseExecutor;
