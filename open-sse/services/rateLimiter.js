// Per-connection concurrency and sliding-window RPM limiter (in-process).
//
// State is keyed by connection id and lives in memory: 9router runs as a single
// Node process, so a restart drops the counters, which is the intended cost of
// not writing to SQLite on every request.
//
// Waiting requests are served first-in-first-out: with concurrency 1, client A
// gets the slot, client B waits, and when A finishes B is served before A's
// next request. With concurrency N, N requests run side by side and only the
// excess waits.

const WINDOW_MS = 60_000;
export const DEFAULT_MAX_WAIT_MS = 60_000;

const slots = new Map();

function getSlot(connectionId) {
  let slot = slots.get(connectionId);
  if (!slot) {
    slot = { active: 0, sent: [], queue: [], timer: null };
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
  return 1_000;
}

function grant(slot, queueWaitMs = 0) {
  slot.active += 1;
  slot.sent.push(Date.now());
  let released = false;
  return {
    ok: true,
    queueWaitMs,
    release: () => {
      if (released) return;
      released = true;
      slot.active = Math.max(0, slot.active - 1);
      pump(slot);
    },
  };
}

function dropWaiter(slot, waiter) {
  const idx = slot.queue.indexOf(waiter);
  if (idx !== -1) slot.queue.splice(idx, 1);
}

function clearWaiter(waiter) {
  clearTimeout(waiter.timeoutTimer);
  waiter.signal?.removeEventListener?.("abort", waiter.onAbort);
}

// Hand the freed slots to the head of the queue, in order. Someone blocked by
// the RPM window waits for the window to slide instead of being skipped, so
// order is preserved.
function pump(slot, limits) {
  const activeLimits = limits || slot.limits;
  if (!activeLimits) return;
  slot.limits = activeLimits;
  while (slot.queue.length) {
    const waiter = slot.queue[0];
    if (waiter.settled) { slot.queue.shift(); continue; }
    if (!blockedReason(slot, activeLimits)) {
      slot.queue.shift();
      clearWaiter(waiter);
      waiter.settled = true;
      waiter.resolve(grant(slot, Date.now() - waiter.enqueuedAt));
      continue;
    }
    if (blockedReason(slot, activeLimits) === "rpm" && !slot.timer) {
      slot.timer = setTimeout(() => {
        slot.timer = null;
        pump(slot, activeLimits);
      }, retryAfterMs(slot, activeLimits));
      slot.timer.unref?.();
    }
    break;
  }
}

/**
 * Wait for a turn on this connection. Resolves with a release handle, a 429
 * payload (reason + retryAfterMs) after maxWaitMs, or an aborted marker when
 * the client went away while waiting.
 * @returns {Promise<{ok: true, release: () => void} | {ok: false, reason: string, retryAfterMs: number} | {ok: false, aborted: true}>}
 */
export function acquireConnectionSlot(connectionId, limits, { signal, maxWaitMs = DEFAULT_MAX_WAIT_MS } = {}) {
  if (!connectionId || (!limits?.maxConcurrency && !limits?.requestsPerMinute)) {
    return Promise.resolve({ ok: true, release: () => {} });
  }
  const slot = getSlot(connectionId);
  slot.limits = limits;
  const now = Date.now();
  prune(slot, now);

  if (signal?.aborted) return Promise.resolve({ ok: false, aborted: true });

  // No one waiting and a slot is free: take it directly.
  if (!slot.queue.length && !blockedReason(slot, limits)) {
    return Promise.resolve(grant(slot));
  }

  return new Promise((resolve) => {
    const waiter = {
      resolve,
      settled: false,
      enqueuedAt: Date.now(),
      signal,
      onAbort: () => {
        if (waiter.settled) return;
        waiter.settled = true;
        clearWaiter(waiter);
        dropWaiter(slot, waiter);
        resolve({ ok: false, aborted: true });
        pump(slot, limits);
      },
      timeoutTimer: null,
    };
    waiter.timeoutTimer = setTimeout(() => {
      if (waiter.settled) return;
      waiter.settled = true;
      clearWaiter(waiter);
      dropWaiter(slot, waiter);
      const reason = blockedReason(slot, limits) || "concurrency";
      resolve({ ok: false, reason, retryAfterMs: retryAfterMs(slot, limits) });
      pump(slot, limits);
    }, maxWaitMs);
    waiter.timeoutTimer.unref?.();
    signal?.addEventListener?.("abort", waiter.onAbort, { once: true });
    slot.queue.push(waiter);
  });
}

/**
 * Hold the slot until the response body finishes. The chat handler returns a
 * stream it never consumes itself, so releasing at return time would free the
 * slot while the upstream is still streaming.
 */
// A consumer that stops pulling (or never starts) would otherwise pin the slot
// until the upstream closes the stream.
export const RELEASE_IDLE_MS = 120_000;

export function releaseOnResponseComplete(response, release, signal = null) {
  if (!response?.body) {
    release();
    return response;
  }
  if (signal) {
    if (signal.aborted) {
      release();
      return response;
    }
    signal.addEventListener("abort", release, { once: true });
  }
  // Reset on every chunk so a legitimately long stream is not cut off; it only
  // fires when the consumer stops pulling.
  let idleTimer = null;
  const touchIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(release, RELEASE_IDLE_MS);
    idleTimer.unref?.();
  };
  touchIdle();
  const reader = response.body.getReader();
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          clearTimeout(idleTimer);
          release();
          controller.close();
          return;
        }
        touchIdle();
        controller.enqueue(value);
      } catch (error) {
        clearTimeout(idleTimer);
        release();
        controller.error(error);
      }
    },
    cancel(reason) {
      clearTimeout(idleTimer);
      release();
      return reader.cancel(reason);
    },
  });
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function __resetRateLimiter() {
  for (const slot of slots.values()) {
    clearTimeout(slot.timer);
    for (const waiter of slot.queue) clearWaiter(waiter);
  }
  slots.clear();
}