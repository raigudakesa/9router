// Shared header pipeline for compatible-provider nodes: used by the chat
// executor and by the dashboard "get models" probe so both send the same set.

import { applyForwardAllHeaders, applyHeaderOverrides, applyHeaderRenames, resolveCustomHeaders, REMOVE_HEADER } from "./headerTemplate.js";
import { getOrResolvePersistent } from "./headerCache.js";
import { buildAutoImpersonatedHeaders, detectHarnessFromHeaders, isAutoImpersonateActive } from "../services/harnessAutoImpersonate.js";

// Headers the gateway must inject itself even when the client set is forwarded.
const GATEWAY_HEADERS = new Set([
  "authorization", "x-api-key", "content-type", "accept", "anthropic-version",
]);

// Merge the gateway headers the client did not forward into the client-forwarded set.
export function buildForwardedHeaderSet(baseHeaders, clientForwarded) {
  const lowerForwarded = new Set(Object.keys(clientForwarded).map((k) => k.toLowerCase()));
  for (const [name, value] of Object.entries(baseHeaders)) {
    const lower = name.toLowerCase();
    if (!GATEWAY_HEADERS.has(lower) || lowerForwarded.has(lower)) continue;
    clientForwarded[name] = value;
  }
  return clientForwarded;
}

/**
 * Apply Forward All Header, then custom/fallback header rows, then rename rules.
 * `credentials.providerSpecificData` carries the node config; `requestHeaders`
 * is the client set that 9router received.
 */
export function applyCompatibleNodeHeaders(headers, credentials, requestHeaders) {
  const psd = credentials?.providerSpecificData || {};
  if (isAutoImpersonateActive(psd)) {
    const harness = detectHarnessFromHeaders(requestHeaders);
    if (harness) {
      const impersonated = buildAutoImpersonatedHeaders(headers, harness, requestHeaders, psd.forwardAllHeaders === true);
      for (const key of Object.keys(headers)) delete headers[key];
      Object.assign(headers, impersonated);
      return headers;
    }
  }
  const customHeaders = psd.customHeaders;
  const fallbackHeaders = psd.fallbackHeaders;
  const renameHeaders = psd.renameHeaders;

  let forwardedNames;
  if (psd.forwardAllHeaders) {
    const clientForwarded = applyForwardAllHeaders({}, requestHeaders);
    // Gateway headers re-added from baseHeaders below are not client-sent.
    forwardedNames = new Set(Object.keys(clientForwarded).map((k) => k.toLowerCase()));
    const forwarded = buildForwardedHeaderSet(headers, clientForwarded);
    for (const key of Object.keys(headers)) delete headers[key];
    Object.assign(headers, forwarded);
  }

  if (customHeaders || fallbackHeaders) {
    try {
      const connId = credentials?.connectionId || credentials?.email || credentials?.id || "default";
      const ttlByName = new Map();
      for (const h of [...(customHeaders || []), ...(fallbackHeaders || [])]) {
        if (h && typeof h.name === "string" && h.ttlMinutes != null) ttlByName.set(h.name.trim().toLowerCase(), h.ttlMinutes);
      }
      const nowFn = credentials?._nowForTest;
      const resolveValue = (name, rawValue, defaultResolve) => {
        // Forwarded values are per-request — never cache or persist them.
        if (rawValue.includes("{forward:")) return defaultResolve();
        const ttl = ttlByName.get(name.toLowerCase());
        if (ttl == null || connId === "default") return defaultResolve();
        const key = connId + "\0" + name.toLowerCase() + "\0" + rawValue;
        return getOrResolvePersistent(key, ttl, defaultResolve, nowFn ? nowFn() : undefined);
      };
      const resolved = resolveCustomHeaders(customHeaders, {
        resolveValue,
        requestHeaders,
        fallbackHeaders,
        forwardedNames,
      });
      applyHeaderOverrides(headers, resolved);
    } catch {
      /* fail-open */
    }
  }

  if (Array.isArray(renameHeaders) && renameHeaders.length) applyHeaderRenames(headers, renameHeaders);
  return headers;
}

export { REMOVE_HEADER };
