const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MAX_CONCURRENCY = 1000;
const MAX_RPM = 100000;

function normalizeLimitValue(value, { min, max, label }) {
  if (value === null || value === undefined || value === "") return { value: null, error: null };
  const num = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof num !== "number" || !Number.isInteger(num) || num < min || num > max) {
    return { value: null, error: `${label} must be an integer between ${min} and ${max}` };
  }
  return { value: num, error: null };
}

// Per-connection limits stored on the node: null means Auto (no limit).
export function normalizeNodeLimits(input = {}) {
  const concurrency = normalizeLimitValue(input.maxConcurrency, { min: 1, max: MAX_CONCURRENCY, label: "Max concurrency" });
  if (concurrency.error) return { error: concurrency.error };
  const rpm = normalizeLimitValue(input.requestsPerMinute, { min: 1, max: MAX_RPM, label: "Requests per minute" });
  if (rpm.error) return { error: rpm.error };
  return {
    maxConcurrency: concurrency.value,
    requestsPerMinute: rpm.value,
    forwardAllHeaders: input.forwardAllHeaders === true,
    error: null,
  };
}

function normalizeTtl(ttl) {
  if (ttl === null || ttl === undefined) return null;
  if (typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < 0) return null;
  return ttl;
}

export function normalizeCustomHeaders(input) {
  if (!Array.isArray(input)) return { headers: [], error: null };

  const byLower = new Map();
  for (const row of input) {
    if (!row || typeof row.name !== "string") continue;
    const name = row.name.trim();
    if (!name) continue;
    if (!HEADER_NAME_RE.test(name)) {
      return { headers: [], error: `Invalid header name: "${name}"` };
    }
    const value = typeof row.value === "string" ? row.value : "";
    if (/[\r\n]/.test(value)) {
      return { headers: [], error: `Invalid header value for "${name}"` };
    }
    byLower.set(name.toLowerCase(), { name, value, ttlMinutes: normalizeTtl(row.ttlMinutes) });
  }
  return { headers: [...byLower.values()], error: null };
}

// Fallback headers use the same row shape and validation; no TTL/persist.
export function normalizeFallbackHeaders(input) {
  if (!Array.isArray(input)) return { headers: [], error: null };
  const { headers, error } = normalizeCustomHeaders(
    input.map((row) => (row && typeof row === "object" ? { name: row.name, value: row.value } : row))
  );
  return { headers, error };
}

// Rename rules use the same row shape ({name: from, value: to}) but both sides
// are header names, so each is validated — `to` is what reaches the wire.
export function normalizeRenameHeaders(input) {
  if (!Array.isArray(input)) return { headers: [], error: null };
  const out = [];
  const seen = new Map();
  for (const row of input) {
    if (!row || typeof row.name !== "string" || typeof row.value !== "string") continue;
    const from = row.name.trim();
    const to = row.value.trim();
    if (!from && !to) continue;
    if (!HEADER_NAME_RE.test(from)) return { headers: [], error: `Invalid header name: "${from}"` };
    if (!HEADER_NAME_RE.test(to)) return { headers: [], error: `Invalid rename target: "${to}"` };
    seen.set(from.toLowerCase(), { name: from, value: to });
  }
  out.push(...seen.values());
  return { headers: out, error: null };
}
