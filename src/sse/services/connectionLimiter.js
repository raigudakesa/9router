import { acquireConnectionSlot, readLimits, DEFAULT_MAX_WAIT_MS } from "open-sse/services/rateLimiter.js";
import { errorResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";

/**
 * Wait for a turn on one connection. The queue is FIFO, so waiting clients are
 * served in the order they arrived.
 * @returns {Promise<{ok: true, release: () => void} | {ok: false, reason: string, retryAfterMs: number, limits: object} | {ok: false, aborted: true}>}
 */
export async function acquireWithRetry(credentials, signal, maxWaitMs = DEFAULT_MAX_WAIT_MS) {
  const limits = readLimits(credentials?.providerSpecificData);
  if (!limits.maxConcurrency && !limits.requestsPerMinute) return { ok: true, release: () => {} };
  const result = await acquireConnectionSlot(credentials.connectionId, limits, { signal, maxWaitMs });
  if (result.ok || result.aborted) return result;
  return { ...result, limits };
}

/** 429 for a key pool where every connection is at its configured limit. */
export function connectionLimitResponse(provider, limited) {
  const retryAfterSec = Math.max(Math.ceil((limited.retryAfterMs || 1000) / 1000), 1);
  const what = limited.reason === "rpm"
    ? `${limited.limits.requestsPerMinute} requests per minute`
    : `${limited.limits.maxConcurrency} concurrent requests`;
  return errorResponse(
    HTTP_STATUS.RATE_LIMITED,
    `[${provider}] ${what} limit reached`,
    { "x-should-retry": "true", "retry-after": String(retryAfterSec) }
  );
}
