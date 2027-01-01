// End-to-end against a real local upstream: two sequential requests through the
// real handleChat + DefaultExecutor must both reach the upstream. This is the
// reproduction for "upstream log appears once, then 429 forever".
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import http from "node:http";

const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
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

let server;
let port;
let upstreamHits = 0;
let hold = false;
let active = 0;
let maxActive = 0;
let arrivals = [];
let gates = [];

function sendUpstream(res) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
  res.write("data: [DONE]\n\n");
  res.end();
}

function marker(raw) {
  try {
    const content = JSON.parse(raw).messages?.at(-1)?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.map((p) => p.text || "").join("");
  } catch { /* non-JSON body: fall through */ }
  return "";
}

beforeEach(async () => {
  __resetRateLimiter();
  upstreamHits = 0;
  hold = false;
  active = 0;
  maxActive = 0;
  arrivals = [];
  gates = [];
  server = http.createServer((req, res) => {
    upstreamHits++;
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      arrivals.push(marker(raw) || `hit-${upstreamHits}`);
      if (!hold) return sendUpstream(res);
      active++;
      maxActive = Math.max(maxActive, active);
      let released = false;
      gates.push(() => {
        if (released) return;
        released = true;
        active--;
        sendUpstream(res);
      });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  mocks.getProviderCredentials.mockReset().mockResolvedValue({
    connectionId: "conn-e2e",
    connectionName: "key-1",
    apiKey: "sk-upstream",
    providerSpecificData: {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiType: "chat",
      maxConcurrency: 1,
    },
  });
});

afterEach(async () => {
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
});

const post = (content = "hi") => new Request("http://localhost/v1/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model: "openai-compatible-chat-e2e/m", stream: true, messages: [{ role: "user", content }] }),
});

async function waitFor(pred, timeoutMs = 2000) {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for upstream arrivals");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("real upstream, concurrency 1", () => {
  it("serves two sequential requests and reaches upstream twice", async () => {
    const r1 = await handleChat(post());
    expect(r1.status).toBe(200);
    await r1.text();

    const r2 = await handleChat(post());
    expect(r2.status).toBe(200);
    await r2.text();

    expect(upstreamHits).toBe(2);
  });
});

describe("real upstream, concurrency 2 with five clients", () => {
  it("runs two at a time, queues the other three, and serves them in arrival order", async () => {
    hold = true;
    mocks.getProviderCredentials.mockResolvedValue({
      connectionId: "conn-e2e",
      connectionName: "key-1",
      apiKey: "sk-upstream",
      providerSpecificData: {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiType: "chat",
        maxConcurrency: 2,
      },
    });
    const clients = ["req-1", "req-2", "req-3", "req-4", "req-5"].map((tag) =>
      handleChat(post(tag)).then(async (r) => ({ tag, status: r.status, body: await r.text() }))
    );

    await waitFor(() => arrivals.length === 2);
    await new Promise((r) => setTimeout(r, 40));
    expect(arrivals).toEqual(["req-1", "req-2"]);
    expect(active).toBe(2);
    expect(maxActive).toBe(2);

    gates[0]();
    await waitFor(() => arrivals.length === 3);
    expect(active).toBe(2);

    gates[1]();
    await waitFor(() => arrivals.length === 4);
    expect(active).toBe(2);

    gates[2]();
    await waitFor(() => arrivals.length === 5);
    expect(active).toBe(2);

    gates[3]();
    gates[4]();
    const results = await Promise.all(clients);

    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(results.every((r) => r.body.includes('"content":"hi"'))).toBe(true);
    expect(arrivals).toEqual(["req-1", "req-2", "req-3", "req-4", "req-5"]);
    expect(maxActive).toBe(2);
    expect(upstreamHits).toBe(5);
  });
});
