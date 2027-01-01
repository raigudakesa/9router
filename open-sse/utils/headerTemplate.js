import crypto from "node:crypto";

const CHARSETS = {
  lalpha: "abcdefghijklmnopqrstuvwxyz",
  ualpha: "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
  ralpha: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
  num: "0123456789",
  symbol: "-._~",
};

const MAX_LENGTH = 256;
const MAX_REF_DEPTH = 20;

// Uniform random int in [0, max) via rejection sampling (no modulo bias).
function secureRandomInt(max) {
  if (max <= 0) return 0;
  const limit = Math.floor(0xffffffff / max) * max;
  let x;
  do {
    x = crypto.randomBytes(4).readUInt32BE(0);
  } while (x >= limit);
  return x % max;
}

// --- opencode session id --------------------------------------------------
// Mirrors anomalyco/opencode's Identifier: create("ses", "descending").
// Format: "ses_" + 12 hex (descending-encoded Date.now()*0x1000 + counter,
// 6 big-endian bytes) + 14 base62 random chars = "ses_" + 26 chars.
// Ref: packages/opencode/src/id/id.ts (LENGTH = 26, prefix session = "ses").
const OPENCODE_ID_LENGTH = 26;
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

// Module-local monotonic counter (matches opencode's per-timestamp counter).
let ocLastTimestamp = 0;
let ocCounter = 0;

function randomBase62(length) {
  const bytes = crypto.randomBytes(length);
  let result = "";
  for (let i = 0; i < length; i++) result += BASE62[bytes[i] % 62];
  return result;
}

// Generate a fresh opencode-style session id ("ses_...").
export function generateOpencodeSessionId(timestamp = Date.now()) {
  if (timestamp !== ocLastTimestamp) {
    ocLastTimestamp = timestamp;
    ocCounter = 0;
  }
  ocCounter++;

  // descending direction: bit-inverted, so newer ids sort first
  let now = BigInt(timestamp) * BigInt(0x1000) + BigInt(ocCounter);
  now = ~now;

  const timeBytes = Buffer.alloc(6);
  for (let i = 0; i < 6; i++) {
    timeBytes[i] = Number((now >> BigInt(40 - 8 * i)) & BigInt(0xff));
  }

  return "ses_" + timeBytes.toString("hex") + randomBase62(OPENCODE_ID_LENGTH - 12);
}

const SPECIAL_TOKENS = {
  uuid_v4: () => crypto.randomUUID(),
  opencode_session: () => generateOpencodeSessionId(),
};

// Resolve one {charset[_charset...][:length]} token → string, or null if invalid.
function resolveDynamicToken(inner, random) {
  const [charsetPart, lengthPart] = inner.split(":");
  const names = charsetPart.split("_");
  let pool = "";
  for (const n of names) {
    const set = CHARSETS[n];
    if (!set) return null; // unknown charset → leave literal
    pool += set;
  }
  let length = 1;
  if (lengthPart !== undefined) {
    if (!/^\d+$/.test(lengthPart)) return null;
    length = parseInt(lengthPart, 10);
    if (length < 1 || length > MAX_LENGTH) return null;
  }
  let out = "";
  for (let i = 0; i < length; i++) out += pool[random(pool.length)];
  return out;
}

// Resolve ONLY dynamic tags in a string. Header refs left untouched.
export function resolveTemplateValue(value, opts = {}) {
  if (typeof value !== "string") return "";
  const random = opts.random || secureRandomInt;
  return value.replace(/\{([^{}:]+(?::\d+)?)\}/g, (match, inner) => {
    if (inner.startsWith("header:")) return match; // header ref handled later
    // Special standalone tokens (exact match, not combinable, no length).
    const special = SPECIAL_TOKENS[inner];
    if (special) return special();
    const resolved = resolveDynamicToken(inner, random);
    return resolved === null ? match : resolved;
  });
}

// Resolve {header:Name} refs against a resolved-value map (case-insensitive).
function resolveRefs(value, lowerMap, depth) {
  if (depth > MAX_REF_DEPTH) return value.replace(/\{header:[^{}]+\}/g, "");
  return value.replace(/\{header:([^{}]+)\}/g, (_m, name) => {
    const target = lowerMap[name.trim().toLowerCase()];
    if (target === undefined) return "";
    return resolveRefs(target, lowerMap, depth + 1);
  });
}
// Sentinel emitted for a header whose value cannot be produced — {remove}, or a
// {forward:Name} reference whose source header is absent/blank. Consumers
// (buildHeaders) must delete the header and NOT send it.
export const REMOVE_HEADER = "\u0000__9R_REMOVE__";

// Lowercase a request-header bag (plain object from Node, or Headers-like).
function lowerHeaderMap(source) {
  const out = {};
  if (!source || typeof source !== "object") return out;
  const entries = typeof source.entries === "function" ? [...source.entries()] : Object.entries(source);
  for (const [name, value] of entries) {
    if (typeof name !== "string") continue;
    const v = Array.isArray(value) ? value.join(", ") : value;
    if (v === undefined || v === null) continue;
    out[name.toLowerCase()] = String(v);
  }
  return out;
}

// Node's fetch/undici add a User-Agent of their own ("node", "undici/6.x") when
// the caller set none — a transport default, not a client identity. Forwarding it
// would shadow the configured fallback with the runtime's name.
const SYNTHETIC_UA_RE = /^(?:node|undici)(?:\/[\d.]+)?$/i;

// Resolve {forward:Name} refs from the inbound client request headers.
// Returns null when any referenced header is absent or blank: a forwarded value
// must never be sent empty, so the caller drops the whole header.
function resolveForwardRefs(value, lowerRequestHeaders) {
  if (value.indexOf("{forward:") === -1) return value;
  let missing = false;
  const out = value.replace(/\{forward:([^{}]+)\}/g, (_m, name) => {
    const key = name.trim().toLowerCase();
    const v = lowerRequestHeaders[key];
    if (v === undefined || v.trim() === "" || (key === "user-agent" && SYNTHETIC_UA_RE.test(v.trim()))) {
      missing = true;
      return "";
    }
    return v;
  });
  return missing ? null : out;
}
// Resolve {forward:...} from the request, then dynamic tags. Null = cannot be
// produced (a forwarded source header is absent/blank).
function resolveRawValue(raw, lowerReq) {
  const forwarded = resolveForwardRefs(raw, lowerReq);
  return forwarded === null ? null : resolveTemplateValue(forwarded);
}

// Resolve custom headers for one request.
//   customHeaders (primary) — sent as-is.
//   fallbackHeaders (defaults) — per-name fallbacks: used when the primary value
//   is absent/empty/unresolvable ({remove} or a {forward:...} miss), and added
//   outright when the primary list has no row of that name. Both accept the same
//   tags ({forward:Name}, dynamic tags, {header:Name}).
//   forwardedNames (Set) — lowercase names Forward All Headers took from the
//   client. Those names keep the forwarded value: a fallback row is skipped, and
//   an unresolvable primary row is skipped (an explicit {remove} still removes).
// `resolveValue(name, rawValue, defaultResolve)` is the persistence hook; it is
// only consulted for the effective (primary or fallback) raw value.
export function resolveCustomHeaders(customHeaders, { resolveValue, requestHeaders, fallbackHeaders, forwardedNames } = {}) {
  if (!Array.isArray(customHeaders) && !Array.isArray(fallbackHeaders)) return {};
  const lowerReq = lowerHeaderMap(requestHeaders);

  // Dedup by case-insensitive name, last wins; skip empty names.
  const dedupe = (rows) => {
    const byLower = new Map(); // lowerName → {name, value}
    if (!Array.isArray(rows)) return byLower;
    for (const h of rows) {
      if (!h || typeof h.name !== "string") continue;
      const name = h.name.trim();
      if (!name) continue;
      byLower.set(name.toLowerCase(), { name, value: typeof h.value === "string" ? h.value : "" });
    }
    return byLower;
  };
  const primary = dedupe(customHeaders);
  const fallback = dedupe(fallbackHeaders);

  // Resolve one row: {remove} short-circuits to the sentinel, then the hook
  // (persist cache) wraps the raw-value resolution. null/'' → not sendable.
  const resolveRow = (name, raw) => {
    const defaultResolve = () => resolveRawValue(raw, lowerReq);
    const resolved = resolveValue ? resolveValue(name, raw, defaultResolve) : defaultResolve();
    return resolved === null || resolved === undefined || String(resolved).trim() === ""
      ? REMOVE_HEADER
      : resolved;
  };

  const pass1 = [];
  const lowerMap = {};
  for (const [key, { name, value }] of primary) {
    if (value.trim() === "{remove}") {
      pass1.push({ name, value: REMOVE_HEADER });
      lowerMap[key] = ""; // a {header:...} ref to a removed header → ""
      continue;
    }
    let finalValue = resolveRow(name, value);
    if (finalValue === REMOVE_HEADER && forwardedNames?.has(key)) {
      // The client forwarded this header: an unresolvable Request Header row
      // keeps the client value and its fallback must not replace it.
      lowerMap[key] = "";
      continue;
    }
    // Primary unavailable → its fallback (same name) takes over.
    const fb = fallback.get(key);
    if (finalValue === REMOVE_HEADER && fb && fb.value.trim() && fb.value.trim() !== "{remove}") {
      finalValue = resolveRow(name, fb.value);
    }
    pass1.push({ name, value: finalValue });
    lowerMap[key] = finalValue === REMOVE_HEADER ? "" : finalValue;
  }

  // Fallback-only names (no primary row) are sent unless the client forwarded
  // that header.
  for (const [key, { name, value }] of fallback) {
    if (primary.has(key) || forwardedNames?.has(key)) continue;
    const finalValue = value.trim() === "{remove}" ? REMOVE_HEADER : resolveRow(name, value);
    pass1.push({ name, value: finalValue });
    lowerMap[key] = finalValue === REMOVE_HEADER ? "" : finalValue;
  }

  // Final pass: resolve {header:Name} refs against resolved values.
  const out = {};
  for (const { name, value } of pass1) {
    out[name] = value === REMOVE_HEADER ? REMOVE_HEADER : resolveRefs(value, lowerMap, 0).replace(/[\r\n]/g, "");
  }
  return out;
}

// Headers never forwarded from the incoming client request: hop-by-hop names,
// the client's own auth/cookie, and accept-encoding (the body must decode).
const FORWARD_DROP = new Set([
  "host", "connection", "content-length", "transfer-encoding", "upgrade",
  "te", "keep-alive", "proxy-connection", "proxy-authenticate",
  "proxy-authorization", "accept-encoding",
  "authorization", "x-api-key", "x-goog-api-key", "cookie",
]);

// Forward All Header mode: replace the outgoing header set with the request
// headers the client sent 9router, minus transport/auth/encoding names. Blank
// values and the runtime's synthetic User-Agent (node, undici/x) are not client
// headers, so neither is forwarded.
//
// Prefixes never forwarded:
// - `proxy-*` hop-by-hop.
// - `x-9r-*` 9Router's own bookkeeping stamped on the inbound request (real IP,
//   peer token, proxy marker, CLI token) by custom-server.js, never client-sent.
// - `x-forwarded-*`, `cf-*`, `cdn-*` reveal the client's origin/edge/proxy
//   chain, so they are dropped even when a client sends them itself.
const FORWARD_DROP_PREFIXES = ["proxy-", "x-9r-", "x-forwarded-", "cf-", "cdn-"];

export function applyForwardAllHeaders(headers, requestHeaders) {
  if (!requestHeaders || typeof requestHeaders !== "object") return headers;
  const out = {};
  for (const [name, value] of Object.entries(requestHeaders)) {
    if (typeof name !== "string" || !name.trim()) continue;
    const lower = name.toLowerCase();
    if (FORWARD_DROP.has(lower) || FORWARD_DROP_PREFIXES.some((p) => lower.startsWith(p))) continue;
    if (value === undefined || value === null) continue;
    const str = String(value);
    if (str.trim() === "") continue;
    if (lower === "user-agent" && SYNTHETIC_UA_RE.test(str.trim())) continue;
    out[name] = str;
  }
  return out;
}

// Apply a name→value override map (dashboard "Custom Headers" card / provider
// settings) onto a built header set. Case-insensitive replace: a plain
// Object.assign leaves `Accept` and `accept` side by side, and fetch merges
// duplicates into "a, b" instead of replacing. `{remove}` drops the header.
export function applyHeaderOverrides(headers, overrides) {
  if (!headers || !overrides) return headers;
  for (const [name, rawValue] of Object.entries(overrides)) {
    const existing = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    if (existing) delete headers[existing];
    if (rawValue === REMOVE_HEADER || (typeof rawValue === "string" && rawValue.trim() === "{remove}")) continue;
    headers[name] = rawValue;
  }
  return headers;
}
// Header names the transport owns, not the user:
// - `Host` is deleted from fetch's header list right before dispatch, so a user
//   value can only be applied on the dispatch payload (applyDispatchHeaders).
// - `Content-Length` is always recomputed from the bytes actually written; a
//   user value would make undici reject the request as a length mismatch.
// Both may be listed by the user (the name is accepted); only a content-length
// value is discarded, and the transport reapplies the true one.
const TRANSPORT_FORCED_HEADERS = new Set(["host"]);
const TRANSPORT_COMPUTED_HEADERS = new Set(["content-length"]);

// Pull transport-owned headers out of a built header set, returning the
// name→value map the dispatcher must re-apply, and handing content-length back
// to fetch so it writes the real length. Mutates `headers` (the fetch set).
export function splitTransportHeaders(headers) {
  const force = {};
  for (const name of Object.keys(headers || {})) {
    const lower = name.toLowerCase();
    if (TRANSPORT_COMPUTED_HEADERS.has(lower)) {
      delete headers[name];
      continue;
    }
    if (!TRANSPORT_FORCED_HEADERS.has(lower)) continue;
    const value = headers[name];
    delete headers[name];
    if (typeof value === "string" && value.trim()) force[name] = value;
  }
  return force;
}
// Rename rules: [{name: from, value: to}] (or {from: to}) rewrites the header
// name on the final set, keeping precedence order intact. A rule whose `from`
// is absent is a no-op, so a rename never invents a header. Renaming a name to
// itself only fixes its casing.
export function applyHeaderRenames(headers, renames) {
  if (!headers || !renames) return headers;
  const rules = Array.isArray(renames)
    ? renames.filter((r) => r && typeof r.name === "string" && typeof r.value === "string")
        .map((r) => [r.name.trim(), r.value.trim()])
    : Object.entries(renames).map(([from, to]) => [String(from).trim(), String(to).trim()]);

  for (const [from, to] of rules) {
    if (!from || !to) continue;
    const sourceKey = Object.keys(headers).find((k) => k.toLowerCase() === from.toLowerCase());
    if (sourceKey === undefined) continue;
    const value = headers[sourceKey];
    delete headers[sourceKey];
    const targetKey = Object.keys(headers).find((k) => k.toLowerCase() === to.toLowerCase());
    if (targetKey !== undefined) delete headers[targetKey];
    headers[to] = value;
  }
  return headers;
}
// Names undici's HTTP/1 writer always emits lowercase (client-h1.js): it reads
// their values into request.host / request.contentLength / a connection flag
// and writes its own literal, so the caller's spelling can never reach the
// wire through a fetch dispatcher. A user-chosen spelling for any of them
// requires the raw Node transport (nodeTransport.js).
export const TRANSPORT_CASE_NAMES = new Set(["host", "connection", "content-length"]);

// Spelling to use on the wire for those names. A rename rule counts only when
// it is a casing fix (`host → Host`): the transport owns the value, so renaming
// one of these to an unrelated name cannot be honored by either writer. Only
// names whose spelling is not lowercase are returned — an empty map means the
// ordinary fetch path already produces exactly what the user asked for.
export function resolveTransportCasing(headers, renames) {
  const casing = {};
  for (const name of Object.keys(headers || {})) {
    const lower = name.toLowerCase();
    if (TRANSPORT_CASE_NAMES.has(lower) && name !== lower) casing[lower] = name;
  }
  const rules = Array.isArray(renames)
    ? renames
    : renames && typeof renames === "object"
      ? Object.entries(renames).map(([name, value]) => ({ name, value }))
      : [];
  for (const rule of rules) {
    if (!rule || typeof rule.name !== "string" || typeof rule.value !== "string") continue;
    const from = rule.name.trim().toLowerCase();
    const to = rule.value.trim();
    if (!TRANSPORT_CASE_NAMES.has(from) || to.toLowerCase() !== from) continue;
    // Lowercase is what the ordinary fetch path already writes, so there is
    // nothing to override (and no reason to leave that path).
    if (to === from) delete casing[from];
    else casing[from] = to;
  }
  return casing;
}

// node customHeaders rows ([{name, value}]) or a provider override map
// ({name: value}). Used to strip headers that only exist after fetch injects
// them (sec-fetch-mode, the default accept) — those cannot be deleted from the
// header set handed to fetch, only from the dispatcher payload.
export function collectRemoveHeaders(source) {
  const out = [];
  if (Array.isArray(source)) {
    for (const h of source) {
      if (h && typeof h.name === "string" && h.name.trim() && typeof h.value === "string" && h.value.trim() === "{remove}") {
        out.push(h.name.trim());
      }
    }
  } else if (source && typeof source === "object") {
    for (const [name, value] of Object.entries(source)) {
      if (typeof value === "string" && value.trim() === "{remove}") out.push(name);
    }
  }
  return out;
}
