// Slot leak regression: a throw after the limiter granted a slot must release
// it, or every later request is refused before reaching upstream.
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
const { __resetRateLimiter } = await import("open-sse/services/rateLimiter.js");

const post = (body) => new Request("http://localhost/v1/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

const credentials = {
  connectionId: "conn-1",
  connectionName: "key-1",
  apiKey: "sk-upstream",
  providerSpecificData: { maxConcurrency: 1 },
};

beforeEach(() => {
  __resetRateLimiter();
  mocks.getProviderCredentials.mockReset().mockResolvedValue(credentials);
  mocks.handleChatCore.mockReset();
});

describe("chat handler slot release", () => {
  it("releases the slot when handleChatCore throws, so the next request still runs", async () => {
    mocks.handleChatCore.mockRejectedValueOnce(new Error("upstream exploded"));

    await expect(handleChat(post({ model: "openai/gpt-4o", messages: [] }))).rejects.toThrow("upstream exploded");

    mocks.handleChatCore.mockResolvedValueOnce({
      success: true,
      response: new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
    });
    const res = await handleChat(post({ model: "openai/gpt-4o", messages: [] }));
    expect(res.status).toBe(200);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(2);
  });

  it("does not refuse the first request when a slot is free", async () => {
    mocks.handleChatCore.mockResolvedValueOnce({
      success: true,
      response: new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
    });
    const res = await handleChat(post({ model: "openai/gpt-4o", messages: [] }));
    expect(res.status).toBe(200);
  });

  it("serves two clients in arrival order with concurrency 1", async () => {
    const order = [];
    const gate = {};
    gate.firstStarted = new Promise((r) => { gate.resolveFirst = r; });
    mocks.handleChatCore
      .mockImplementationOnce(async () => {
        order.push("client1");
        gate.resolveFirst();
        await new Promise((r) => setTimeout(r, 20));
        return { success: true, response: new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }) };
      })
      .mockImplementationOnce(async () => {
        order.push("client2");
        return { success: true, response: new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }) };
      });

    const first = handleChat(post({ model: "openai/gpt-4o", messages: [] }));
    await gate.firstStarted;
    const second = handleChat(post({ model: "openai/gpt-4o", messages: [] }));
    const r1 = await first;
    const drain1 = r1.text(); // consumes body, which frees the slot
    const r2 = await second;
    await drain1;
    await r2.text();
    expect(order).toEqual(["client1", "client2"]);
  });
});
