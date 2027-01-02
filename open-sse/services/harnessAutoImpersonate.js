// Auto Impersonate Request Upstream: a compatible node that recognizes the
// calling harness from its User-Agent sends that harness's canonical header set
// and TLS handshake upstream, while the request payload stays the client's.
// Unknown or missing User-Agent is rejected before any credential is used.

import { HARNESS_PRESETS, buildHarnessHeaders, generateHarnessSessionId } from "./harnessTestPayload.js";
import { resolveEmulationConfig } from "./tlsEmulationClient.js";
import { applyForwardAllHeaders } from "../utils/headerTemplate.js";

// Anchored on the harness's own User-Agent prefix (see buildHarnessHeaders).
const UA_PATTERNS = [
  ["opencode", /^opencode\//i],
  ["omp", /^omp\//i],
];

// Gateway-built headers kept on top of the harness set: auth, content-type and
// the Anthropic API version. With Forward All Headers on, a client-sent
// anthropic-version/content-type wins; auth always comes from the gateway.
const GATEWAY_HEADERS = new Set(["authorization", "x-api-key", "content-type", "anthropic-version"]);

export const TERMINAL_ERROR_HEADER = "x-9r-terminal-error";

function headerValue(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  if (typeof headers.get === "function") return String(headers.get(name) ?? "");
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    return Array.isArray(value) ? value.join(", ") : String(value ?? "");
  }
  return "";
}

function lowerHeaderMap(headers) {
  const out = {};
  if (!headers || typeof headers !== "object") return out;
  if (typeof headers.entries === "function") {
    for (const [name, value] of headers.entries()) out[String(name).toLowerCase()] = String(value ?? "");
    return out;
  }
  for (const [name, value] of Object.entries(headers)) {
    out[String(name).toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value ?? "");
  }
  return out;
}

export function detectHarnessFromHeaders(headers) {
  const ua = headerValue(headers, "user-agent").trim();
  if (!ua) return null;
  for (const [id, pattern] of UA_PATTERNS) {
    if (pattern.test(ua)) return id;
  }
  return null;
}

export function isAutoImpersonateActive(providerSpecificData) {
  return providerSpecificData?.autoImpersonateUpstream === true;
}

/**
 * Replace the outgoing header set with the harness canonical set plus the
 * gateway auth/content-type headers. With Forward All Headers on, every client
 * header that survives the forward drop rules is sent, gateway headers fill
 * the gaps, and harness identity headers are never generated. Dynamic session
 * headers in the canonical set keep the client's value when the client sent
 * one; anything else the client sent is dropped.
 */
export function buildAutoImpersonatedHeaders(baseHeaders, harness, requestHeaders, forwardAllHeaders) {
  const out = {};
  const base = baseHeaders || {};

  if (forwardAllHeaders === true) {
    Object.assign(out, applyForwardAllHeaders({}, requestHeaders));
    const sent = new Set(Object.keys(out).map((name) => name.toLowerCase()));
    for (const [name, value] of Object.entries(base)) {
      const lower = name.toLowerCase();
      if (GATEWAY_HEADERS.has(lower) && !sent.has(lower)) out[name] = value;
    }
    return out;
  }

  const sessionId = generateHarnessSessionId(harness);
  const canonical = buildHarnessHeaders(harness, sessionId);
  const sessionNames = new Set(
    Object.entries(canonical)
      .filter(([, value]) => value === sessionId)
      .map(([name]) => name.toLowerCase()),
  );
  const client = lowerHeaderMap(requestHeaders);

  for (const [name, value] of Object.entries(base)) {
    if (GATEWAY_HEADERS.has(name.toLowerCase())) out[name] = value;
  }

  for (const [name, value] of Object.entries(canonical)) {
    const lower = name.toLowerCase();
    const clientValue = client[lower];
    const useClient = typeof clientValue === "string"
      && clientValue.trim() !== ""
      && sessionNames.has(lower);
    out[name] = useClient ? clientValue : value;
  }
  return out;
}

/** The harness TLS preset wins over the node's own TLS emulation. */
export function resolveAutoImpersonateEmulation(providerSpecificData, harness) {
  if (!harness) return null;
  const preset = HARNESS_PRESETS[harness]?.tlsPreset;
  if (preset) return resolveEmulationConfig({ preset });
  return resolveEmulationConfig(providerSpecificData?.tlsEmulation);
}

export function harnessNotRecognizedResponse({ headers, format = "openai" }) {
  const ua = headerValue(headers, "user-agent").trim() || "(none)";
  const message = `Unrecognized client harness (user-agent: ${ua})`;
  const body = format === "claude"
    ? { type: "error", error: { type: "invalid_request_error", code: "harness_not_recognized", message } }
    : { error: { type: "harness_not_recognized", code: "harness_not_recognized", message } };
  return new Response(JSON.stringify(body), {
    status: 400,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      [TERMINAL_ERROR_HEADER]: "1",
    },
  });
}

/** Returns the reject response when the node opts in and the UA is unknown. */
export function autoImpersonateRejectResponse(node, headers, format = "openai") {
  if (!node || node.autoImpersonateUpstream !== true) return null;
  if (detectHarnessFromHeaders(headers)) return null;
  return harnessNotRecognizedResponse({ headers, format });
}

export function isTerminalErrorResponse(response) {
  return response?.headers?.get?.(TERMINAL_ERROR_HEADER) === "1";
}
