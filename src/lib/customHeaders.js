const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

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
