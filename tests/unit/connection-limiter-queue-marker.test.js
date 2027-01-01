// The request line must mark a request that had to wait in the rate limiter
// queue, so an operator can tell a queued request from a served one.
import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  handleChatCore: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false, comboStrategy: "fallback" }),
  getModelAliases: async () => ({}),
  getComboByName: async () => null,
  getProviderNodes: async () => [],
  getCombos: async () => [],
  getProviderConnections: async () => [],
  getProviderConnectionById: async () => null,
  getCustomModels: async () => [],
  getCustomModelCaps: async () => null,
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [] }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({
  getApiKeyByKey: async () => null,
  isKeyExpired: () => false,
}));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
  clearAccountError: vi.fn(),
  extractApiKey: (request) => {
    const a = request.headers.get("Authorization");
    return a?.startsWith("Bearer ") ? a.slice(7) : request.headers.get("x-api-key");
  },
  isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_p, c) => c,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));

const { handleChat } = await import("../../src/sse/handlers/chat.js");
const { __resetRateLimiter, acquireConnectionSlot } = await import("open-sse/services/rateLimiter.js");

const post = () => new Request("http://localhost/v1/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model: "openai/gpt-4o", messages: [] }),
});

const credentials = {
  connectionId: "conn-1",
  connectionName: "key-1",
  apiKey: "sk-upstream",
  providerSpecificData: { maxConcurrency: 1 },
};

const limits = { maxConcurrency: 1, requestsPerMinute: null };

beforeEach(() => {
  __resetRateLimiter();
  mocks.getProviderCredentials.mockReset().mockResolvedValue(credentials);
  mocks.handleChatCore.mockReset().mockResolvedValue({
    success: true,
    response: new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
  });
});

describe("queue wait marker", () => {
  it("passes a positive queueWaitMs to chatCore when the slot was held", async () => {
    const held = await acquireConnectionSlot("conn-1", limits, { maxWaitMs: 5000 });
    expect(held.ok).toBe(true);

    const pending = handleChat(post());
    await new Promise((r) => setTimeout(r, 30));
    held.release();
    const res = await pending;
    await res.text();

    const args = mocks.handleChatCore.mock.calls[0][0];
    expect(args.queueWaitMs).toBeGreaterThan(0);
  });

  it("passes 0 when the slot was free", async () => {
    const res = await handleChat(post());
    await res.text();
    expect(mocks.handleChatCore.mock.calls[0][0].queueWaitMs).toBe(0);
  });
});
