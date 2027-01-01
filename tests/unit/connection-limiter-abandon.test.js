// Reproduction for "upstream log appears once, then 429 forever": the slot is
// held until the client finishes consuming the stream. A client that stops
// reading without cancelling (or a consumer that never pulls) must not pin the
// slot forever: the abort signal frees it immediately, and the idle timeout
// (RELEASE_IDLE_MS, reset per chunk) frees it when nothing signals at all.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import http from "node:http";

const mocks = vi.hoisted(() => ({ getProviderCredentials: vi.fn() }));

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
const { __resetRateLimiter, acquireConnectionSlot, RELEASE_IDLE_MS } = await import("open-sse/services/rateLimiter.js");

let server;
let port;
let upstreamHits = 0;

beforeEach(async () => {
  __resetRateLimiter();
  upstreamHits = 0;
  server = http.createServer((req, res) => {
    upstreamHits++;
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  mocks.getProviderCredentials.mockReset().mockResolvedValue({
    connectionId: "conn-pin",
    connectionName: "key-1",
    apiKey: "sk-upstream",
    providerSpecificData: { baseUrl: `http://127.0.0.1:${port}/v1`, apiType: "chat", maxConcurrency: 1 },
  });
});

afterEach(async () => {
  await new Promise((r) => server.close(r));
});

const post = (signal) => new Request("http://localhost/v1/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model: "openai-compatible-chat-e2e/m", stream: true, messages: [{ role: "user", content: "hi" }] }),
  ...(signal ? { signal } : {}),
});

const probeFree = async () => {
  const r = await acquireConnectionSlot("conn-pin", { maxConcurrency: 1, requestsPerMinute: null }, { maxWaitMs: 20 });
  if (r.ok) { r.release(); return true; }
  return false;
};

const limits = { maxConcurrency: 1, requestsPerMinute: null };

async function expectIdleRelease(stopReading) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const res = await handleChat(post());
    expect(res.status).toBe(200);
    if (stopReading) await res.body.getReader().read();
    // Still held before the idle timeout.
    const early = acquireConnectionSlot("conn-pin", limits, { maxWaitMs: 50 });
    await vi.advanceTimersByTimeAsync(50);
    expect(await early).toMatchObject({ ok: false, reason: "concurrency" });
    await vi.advanceTimersByTimeAsync(RELEASE_IDLE_MS - 50);
  } finally {
    vi.useRealTimers();
  }
  expect(await probeFree()).toBe(true);
}

describe("slot released even when the consumer does not finish reading", () => {
  it("client reads one chunk then stops without cancelling: freed after the idle timeout", async () => {
    await expectIdleRelease(true);
  });

  it("response body is never read at all: freed after the idle timeout", async () => {
    await expectIdleRelease(false);
  });

  it("freed immediately when the request aborts", async () => {
    const controller = new AbortController();
    const res = await handleChat(post(controller.signal));
    expect(res.status).toBe(200);
    controller.abort();
    expect(await probeFree()).toBe(true);
  });
});
