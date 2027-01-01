// Per-connection concurrency and sliding-window RPM limiter (in-process).
//
// State is keyed by connection id and lives in memory: 9router runs as a single
// Node process, so a restart drops the counters, which is the intended cost of
// not writing to SQLite on every request.

const WINDOW_MS = 60_000;

const slots = new Map();

function getSlot(connectionId) {
  let slot = slots.get(connectionId);
  if (!slot) {
    slot = { active: 0, sent: [] };
    slots.set(connectionId, slot);
  }
  return slot;
}

function prune(slot, now) {
  const cutoff = now - WINDOW_MS;
  while (slot.sent.length && slot.sent[0] <= cutoff) slot.sent.shift();
}

/** Read limits off providerSpecificData; null means "Auto" (no limit). */
export function readLimits(providerSpecificData) {
  const maxConcurrency = Number.isInteger(providerSpecificData?.maxConcurrency) && providerSpecificData.maxConcurrency > 0
    ? providerSpecificData.maxConcurrency
    : null;
  const requestsPerMinute = Number.isInteger(providerSpecificData?.requestsPerMinute) && providerSpecificData.requestsPerMinute > 0
    ? providerSpecificData.requestsPerMinute
    : null;
  return { maxConcurrency, requestsPerMinute };
}

function blockedReason(slot, limits) {
  if (limits.maxConcurrency && slot.active >= limits.maxConcurrency) return "concurrency";
  if (limits.requestsPerMinute && slot.sent.length >= limits.requestsPerMinute) return "rpm";
  return null;
}

function retryAfterMs(slot, limits) {
  if (limits.requestsPerMinute && slot.sent.length >= limits.requestsPerMinute) {
    const oldest = slot.sent[0];
    if (oldest != null) return Math.max(oldest + WINDOW_MS - Date.now(), 1);
  }
  return 1000;
}

/**
 * One reservation attempt. Callers retry on failure; the limiter itself never
 * sleeps so the retry policy stays in one place.
 * @returns {{ok: true, release: () => void} | {ok: false, reason: string, retryAfterMs: number}}
 */
export function acquireConnectionSlot(connectionId, limits) {
  if (!connectionId || (!limits?.maxConcurrency && !limits?.requestsPerMinute)) {
    return { ok: true, release: () => {} };
  }
  const slot = getSlot(connectionId);
  const now = Date.now();
  prune(slot, now);
  const reason = blockedReason(slot, limits);
  if (reason) return { ok: false, reason, retryAfterMs: retryAfterMs(slot, limits) };
  slot.active += 1;
  slot.sent.push(now);
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      slot.active = Math.max(0, slot.active - 1);
    },
  };
}

/**
 * Hold the slot until the response body finishes. The chat handler returns a
 * stream it never consumes itself, so releasing at return time would free the
 * slot while the upstream is still streaming.
 */
export function releaseOnResponseComplete(response, release) {
  if (!response?.body) {
    release();
    return response;
  }
  const reader = response.body.getReader();
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    cancel(reason) {
      release();
      return reader.cancel(reason);
    },
  });
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function __resetRateLimiter() {
  slots.clear();
}
