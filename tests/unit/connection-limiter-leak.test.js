import { describe, it, expect, beforeEach } from "vitest";
import { acquireConnectionSlot, __resetRateLimiter } from "open-sse/services/rateLimiter.js";

const limits = { maxConcurrency: 1, requestsPerMinute: null };

beforeEach(() => __resetRateLimiter());

describe("acquireConnectionSlot", () => {
  it("grants a slot and frees it on release", () => {
    const slot = acquireConnectionSlot("conn-1", limits);
    expect(slot.ok).toBe(true);
    slot.release();
    expect(acquireConnectionSlot("conn-1", limits).ok).toBe(true);
  });

  it("blocks when the slot is held, then frees after release", () => {
    const held = acquireConnectionSlot("conn-1", limits);
    expect(held.ok).toBe(true);
    const blocked = acquireConnectionSlot("conn-1", limits);
    expect(blocked).toMatchObject({ ok: false, reason: "concurrency" });
    held.release();
    expect(acquireConnectionSlot("conn-1", limits).ok).toBe(true);
  });
});
