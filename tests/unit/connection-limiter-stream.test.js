// End-to-end slot release: a real streaming SSE response through the chat
// handler, with the limiter active. The slot must be freed once the client has
// read the stream, and again on the error paths.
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
const { acquireConnectionSlot } = await import("open-sse/services/rateLimiter.js");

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

function sseResponse() {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
      c.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

beforeEach(() => {
  __resetRateLimiter();
  mocks.getProviderCredentials.mockReset().mockResolvedValue(credentials);
  mocks.handleChatCore.mockReset();
});

describe("streaming chat slot release", () => {
  it("frees the slot once the client has read the stream", async () => {
    mocks.handleChatCore.mockResolvedValue({ success: true, response: sseResponse() });

    const res = await handleChat(post({ model: "openai/gpt-4o", stream: true, messages: [] }));
    expect(res.status).toBe(200);
    await res.text(); // client consumes the stream

    const probe = await acquireConnectionSlot("conn-1", { maxConcurrency: 1, requestsPerMinute: null }, { maxWaitMs: 30 });
    expect(probe.ok).toBe(true);
    probe.release();
  });

  it("frees the slot when the client aborts mid-stream", async () => {
    const controller = new AbortController();
    const enc = new TextEncoder();
    let closed = false;
    const slowStream = new ReadableStream({
      start(c) {
        c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
      },
      cancel() { closed = true; },
    });
    mocks.handleChatCore.mockResolvedValue({
      success: true,
      response: new Response(slowStream, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    });

    const res = await handleChat(post({ model: "openai/gpt-4o", stream: true, messages: [] }));
    const reader = res.body.getReader();
    await reader.read();
    reader.cancel();
    await new Promise((r) => setTimeout(r, 10));
    expect(closed).toBe(true);

    const probe = await acquireConnectionSlot("conn-1", { maxConcurrency: 1, requestsPerMinute: null }, { maxWaitMs: 30 });
    expect(probe.ok).toBe(true);
    probe.release();
  });
});
