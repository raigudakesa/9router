import { acquireConnectionSlot, readLimits } from "open-sse/services/rateLimiter.js";
import { errorResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";

const RETRY_DELAY_MS = 1000;
const MAX_RETRIES = 10;

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    };
    const onAbort = () => done();
    const timer = setTimeout(done, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

/**
 * Reserve a slot for one connection, retrying the reservation MAX_RETRIES times
 * with a fixed delay before reporting the limit as reached.
 * @returns {{ok: true, release: () => void} | {ok: false, reason: string, retryAfterMs: number, limits: object} | {ok: false, aborted: true}}
 */
export async function acquireWithRetry(credentials, signal) {
  const limits = readLimits(credentials?.providerSpecificData);
  if (!limits.maxConcurrency && !limits.requestsPerMinute) return { ok: true, release: () => {} };
  let last = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const result = acquireConnectionSlot(credentials.connectionId, limits);
    if (result.ok) return result;
    last = result;
    if (attempt === MAX_RETRIES) break;
    await sleep(RETRY_DELAY_MS, signal);
    if (signal?.aborted) return { ok: false, aborted: true };
  }
  return { ...last, limits };
}

/** 429 for a key pool where every connection is at its configured limit. */
export function connectionLimitResponse(provider, limited) {
  const retryAfterSec = Math.max(Math.ceil((limited.retryAfterMs || RETRY_DELAY_MS) / 1000), 1);
  const what = limited.reason === "rpm"
    ? `${limited.limits.requestsPerMinute} requests per minute`
    : `${limited.limits.maxConcurrency} concurrent requests`;
  return errorResponse(
    HTTP_STATUS.RATE_LIMITED,
    `[${provider}] ${what} limit reached`,
    { "x-should-retry": "true", "retry-after": String(retryAfterSec) }
  );
}
