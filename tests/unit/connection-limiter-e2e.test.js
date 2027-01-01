// End-to-end slot release through the REAL chatCore + a mocked executor.
// The chat handler holds the slot until the returned response body is consumed;
// this test proves the slot is freed after a real streaming response and that a
// second request is not refused.
import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  execute: vi.fn(),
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
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(),
  getRecentLogs: async () => [],
  getRequestDetails: async () => [],
}));
vi.mock("@/lib/requestDetailsDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
}));
vi.mock("@/lib/consoleLogBuffer.js", () => ({
  getConsoleLogSettings: () => ({ showReceivedHeaders: false, showRequestHeaders: false }),
  emitReceivedHeaders: vi.fn(),
  emitRequestHeaders: vi.fn(),
}));
vi.mock("open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(),
    logConvertedResponse: vi.fn(),
    logError: vi.fn(),
  }),
}));
vi.mock("open-sse/executors/index.js", () => ({
  getExecutor: () => ({
    noAuth: true,
    execute: mocks.execute,
    refreshCredentials: vi.fn(async () => null),
  }),
  hasSpecializedExecutor: () => false,
}));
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

function sseResponse(text) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(enc.encode(`data: {"choices":[{"delta":{"content":"${text}"}}]}\n\n`));
      c.enqueue(enc.encode("data: [DONE]\n\n"));
      c.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

beforeEach(() => {
  __resetRateLimiter();
  mocks.getProviderCredentials.mockReset().mockResolvedValue(credentials);
  mocks.execute.mockReset().mockImplementation(async () => ({
    response: sseResponse("hi"),
    url: "https://upstream.test/v1/chat/completions",
    headers: {},
    transformedBody: { model: "gpt-4o", messages: [] },
  }));
});

describe("real chatCore slot release", () => {
  it("frees the slot after a streamed response is consumed, so the next request runs", async () => {
    const res1 = await handleChat(post({ model: "openai/gpt-4o", stream: true, messages: [] }));
    expect(res1.status).toBe(200);
    await res1.text();

    const res2 = await handleChat(post({ model: "openai/gpt-4o", stream: true, messages: [] }));
    expect(res2.status).toBe(200);
    await res2.text();
    expect(mocks.execute).toHaveBeenCalledTimes(2);
  });

  it("frees the slot after a non-streaming response", async () => {
    mocks.execute.mockImplementation(async () => ({
      response: new Response(JSON.stringify({ choices: [{ message: { content: "hi" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
      url: "https://upstream.test/v1/chat/completions",
      headers: {},
      transformedBody: { model: "gpt-4o", messages: [] },
    }));

    const res1 = await handleChat(post({ model: "openai/gpt-4o", messages: [] }));
    await res1.text();
    const res2 = await handleChat(post({ model: "openai/gpt-4o", messages: [] }));
    await res2.text();
    expect(mocks.execute).toHaveBeenCalledTimes(2);
  });
});
