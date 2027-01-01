import { describe, it, expect, beforeEach } from "vitest";
import { acquireConnectionSlot, __resetRateLimiter } from "open-sse/services/rateLimiter.js";

const limits = { maxConcurrency: 1, requestsPerMinute: null };

beforeEach(() => __resetRateLimiter());

describe("acquireConnectionSlot queue", () => {
  it("grants a slot and frees it on release", async () => {
    const slot = await acquireConnectionSlot("conn-1", limits);
    expect(slot.ok).toBe(true);
    slot.release();
    expect((await acquireConnectionSlot("conn-1", limits, { maxWaitMs: 30 })).ok).toBe(true);
  });

  it("queues a second caller instead of failing, and serves it after release", async () => {
    const held = await acquireConnectionSlot("conn-1", limits);
    expect(held.ok).toBe(true);
    const waiting = acquireConnectionSlot("conn-1", limits, { maxWaitMs: 5000 });
    held.release();
    const served = await waiting;
    expect(served.ok).toBe(true);
  });
});
