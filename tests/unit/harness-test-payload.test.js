// "Impersonate Test Payload" (node editor): when a compatible node names a
// harness, its "Check" probe and model test must send what that harness sends
// for a first "Hello" turn (body + identity headers + its TLS handshake)
// instead of the generic "ping" probe. These tests pin the wire shape.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// vi.mock factories are hoisted above imports, so the fixture must be too.
const { impersonatedNode } = vi.hoisted(() => ({
  impersonatedNode: {
    id: "openai-compatible-chat-abc",
    prefix: "oc",
    baseUrl: "https://upstream.test/v1",
    impersonateHarness: "dsh",
  },
}));
vi.mock("@/lib/localDb", () => ({
  getApiKeys: vi.fn(async () => [{ key: "test-key", isActive: true }]),
  findProviderNode: vi.fn(async () => impersonatedNode),
  getProviderConnections: vi.fn(async () => ([
    {
      id: "conn-1",
      provider: impersonatedNode.id,
      apiKey: "upstream-key",
      isActive: true,
      providerSpecificData: { baseUrl: impersonatedNode.baseUrl },
    },
  ])),
}));
vi.mock("@/shared/constants/config", () => ({ UPDATER_CONFIG: { appPort: 20127 } }));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: vi.fn(async () => "cli-token") }));
vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));
// The probe resolves an SSRF guard and the TLS-emulation client; neither is the
// subject here, and tlsEmulationFetch would dial a real socket.
vi.mock("@/shared/utils/ssrfGuard.js", () => ({ assertPublicUrl: vi.fn() }));
vi.mock("@/dashboardGuard", () => ({ isLocalRequest: vi.fn(() => true) }));
vi.mock("open-sse/services/tlsEmulationClient.js", () => ({
  resolveEmulationConfig: vi.fn((cfg) => {
    if (!cfg || typeof cfg !== "object") return null;
    if (cfg.preset === "ohmpi") return { tls: { cipherList: "mock" } };
    if (cfg.preset) return { preset: cfg.preset };
    return cfg.browser || cfg.os || cfg.cipherList ? { ...cfg } : null;
  }),
  tlsEmulationFetch: vi.fn(),
}));

const payload = await import("../../open-sse/services/harnessTestPayload.js");
const { POST } = await import("../../src/app/api/provider-nodes/validate/route.js");
const { pingModelByKind } = await import("../../src/app/api/models/test/ping.js");
const { resolveEmulationConfig, tlsEmulationFetch } = await import("open-sse/services/tlsEmulationClient.js");

// node:https carries the non-emulated probe, and global fetch carries the chat
// call inside the model tester. Only `request` is replaced: proxyFetch.js
// subclasses https.Agent at import time.
const httpsRequest = vi.fn();
vi.mock("node:https", async (importOriginal) => {
  const actual = await importOriginal();
  const patched = { ...actual, request: (...args) => httpsRequest(...args) };
  return { ...patched, default: patched };
});

function jsonResponse(obj, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(obj),
    json: async () => obj,
  };
}

describe("harness test payload", () => {
  it("normalizes only known harness ids", () => {
    expect(payload.normalizeHarness("omp")).toBe("omp");
    expect(payload.normalizeHarness("opencode")).toBe("opencode");
    expect(payload.normalizeHarness("dsh")).toBe("dsh");
    expect(payload.normalizeHarness("hermes")).toBe("hermes");
    expect(payload.normalizeHarness("curl")).toBeNull();
    expect(payload.normalizeHarness("")).toBeNull();
    expect(payload.normalizeHarness(null)).toBeNull();
  });

  it("sends the first-turn body each harness posts, with the caller's model", () => {
    for (const harness of payload.HARNESS_IDS) {
      const body = payload.buildHarnessBody(harness, "real-model-id");
      expect(body.model).toBe("real-model-id");
      expect(body.messages).toEqual([{ role: "user", content: "Hello" }]);
      expect(body.stream).toBe(true);
      expect(body.stream_options).toEqual({ include_usage: true });
    }
  });

  it("keeps `store: false` everywhere except Hermes's SDK path", () => {
    // pi-ai (omp/opencode/dsh) always pins store; Hermes's OpenAI SDK does not.
    for (const harness of ["omp", "opencode", "dsh"]) {
      expect(payload.buildHarnessBody(harness, "m").store).toBe(false);
    }
    expect(payload.buildHarnessBody("hermes", "m").store).toBeUndefined();
  });

  it("carries each harness's identity headers", () => {
    const omp = payload.buildHarnessHeaders("omp", "sess-1");
    expect(omp["User-Agent"]).toMatch(/^omp\/\d/);
    expect(omp["x-session-id"]).toBe("sess-1");

    const oc = payload.buildHarnessHeaders("opencode", "ses_0123456789abABCDEFGHIJKLMN");
    expect(oc["User-Agent"]).toMatch(/^opencode\/latest\/[\d.]+\/cli$/);
    expect(oc["x-opencode-client"]).toBe("cli");
    expect(oc["x-opencode-project"]).toBe("global");
    // Upstream reads the id off any of these.
    for (const key of ["x-opencode-session", "x-opencode-session-id", "x-session-affinity", "x-session-id"]) {
      expect(oc[key]).toBe("ses_0123456789abABCDEFGHIJKLMN");
    }
  });

  it("carries DeepSeek Harness and Hermes identity headers", () => {
    const dsh = payload.buildHarnessHeaders("dsh", "sess-1");
    // dsh-llm/src/attribution.ts: `product/version (+url)`, no session header on
    // the generic OpenAI-compat path.
    expect(dsh["User-Agent"]).toBe("deepseek-harness/0.2.2-rc.5 (+https://github.com/deepseek-ai/deepseek-harness)");
    expect(dsh["Accept"]).toBe("text/event-stream");
    expect(dsh["x-session-id"]).toBeUndefined();

    const hermes = payload.buildHarnessHeaders("hermes", "sess-1");
    expect(hermes["User-Agent"]).toBe("HermesAgent/0.23.3");
    expect(hermes["Accept"]).toBe("text/event-stream");
    expect(hermes["x-session-id"]).toBeUndefined();
  });

  it("attaches a TLS preset only to the Bun harnesses", () => {
    // Hermes is a Python/httpx client: no Bun/BoringSSL handshake to copy.
    expect(payload.HARNESS_PRESETS.hermes.tlsPreset).toBeNull();
    for (const harness of ["omp", "opencode", "dsh"]) {
      expect(payload.HARNESS_PRESETS[harness].tlsPreset).toBe("ohmpi");
    }
  });

  it("generates session ids in each harness's shape", () => {
    const oc = payload.generateHarnessSessionId("opencode");
    // Mirrors OPENCODE_SESSION_RE in open-sse/executors/opencode.js.
    expect(oc).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    expect(oc).not.toBe(payload.generateHarnessSessionId("opencode"));
    expect(payload.generateHarnessSessionId("omp")).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("validate probe with impersonation", () => {
  let fetchMock;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    httpsRequest.mockReset();
    // node:https.request is callback-shaped; resolve the response inline so the
    // promise wrapper in the route settles.
    httpsRequest.mockImplementation((url, options, onResponse) => {
      const res = {
        statusCode: 200,
        on: (event, cb) => {
          if (event === "data") cb(Buffer.from(JSON.stringify({ choices: [{ message: { content: "hi" } }] })));
          if (event === "end") cb();
        },
      };
      onResponse(res);
      return { on: () => {}, end: () => {} };
    });
    // An impersonated probe carries its harness handshake, so it rides the
    // emulation client rather than node:https. Same success shape either way.
    tlsEmulationFetch.mockImplementation(async () => jsonResponse({ choices: [{ message: { content: "hi" } }] }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  function post(body) {
    return POST({ json: async () => body, headers: new Headers(), url: "http://localhost/api" });
  }

  it("posts the harness body and headers instead of the ping probe", async () => {
    const res = await post({
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      type: "openai-compatible",
      modelId: "real-model-id",
      impersonateHarness: "opencode",
    });

    expect(await res.json()).toMatchObject({ valid: true, method: "chat" });
    const [url, options] = tlsEmulationFetch.mock.calls.at(-1);
    expect(String(url)).toBe("https://example.test/v1/chat/completions");

    const body = JSON.parse(options.body);
    expect(body.messages).toEqual([{ role: "user", content: "Hello" }]);
    expect(body.model).toBe("real-model-id");
    expect(body.stream).toBe(true);
    expect(body.store).toBe(false);
    expect(options.headers["User-Agent"]).toMatch(/^opencode\/latest\//);
    expect(options.headers["x-opencode-session"]).toMatch(/^ses_/);
  });

  it("keeps the generic ping probe when impersonation is off", async () => {
    await post({
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      type: "openai-compatible",
      modelId: "real-model-id",
      testPayload: { messages: [{ role: "user", content: "ping" }], max_tokens: 1 },
    });

    const body = JSON.parse(httpsRequest.mock.calls.at(-1)[1].body);
    expect(body.stream).toBe(false);
    expect(body.max_tokens).toBe(1);
    expect(body.store).toBeUndefined();
  });

  it("requires a model id when impersonating", async () => {
    const res = await post({
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      type: "openai-compatible",
      impersonateHarness: "omp",
    });
    expect(await res.json()).toMatchObject({ valid: false, error: expect.stringContaining("Model ID required") });
  });

  it("uses the harness handshake when the node declares no emulation", async () => {
    await post({
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      type: "openai-compatible",
      modelId: "m",
      impersonateHarness: "omp",
    });
    expect(resolveEmulationConfig).toHaveBeenCalledWith({ preset: "ohmpi" });
  });

  it("keeps a node's own emulation over the harness default", async () => {
    await post({
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      type: "openai-compatible",
      modelId: "m",
      impersonateHarness: "omp",
      tlsEmulation: { preset: "chrome_146" },
    });
    // The node's preset resolved first, so the harness fallback never ran.
    expect(resolveEmulationConfig).not.toHaveBeenCalledWith({ preset: "ohmpi" });
  });
});

// The model tester (provider page "Test") must also impersonate: it probes the
// node's own upstream, so it can send the harness's wire there. The internal
// /api/v1 path is only the fallback when the node has no usable connection.
describe("model tester impersonates the harness", () => {
  let fetchMock;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ choices: [{ message: { content: "hi" } }] })
    );
    vi.stubGlobal("fetch", fetchMock);
    tlsEmulationFetch.mockReset();
    tlsEmulationFetch.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n',
      headers: { get: (name) => (name === "content-type" ? "text/event-stream" : null) },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts the harness body and headers straight to the node's upstream", async () => {
    const result = await pingModelByKind("oc/node-model", "llm", "http://127.0.0.1:20127");
    expect(result.ok).toBe(true);

    // dsh carries a TLS preset, so the probe rides the emulation client.
    const [url, init] = tlsEmulationFetch.mock.calls.at(-1);
    expect(url).toBe("https://upstream.test/v1/chat/completions");

    const body = JSON.parse(init.body);
    expect(body.messages).toEqual([{ role: "user", content: "Hello" }]);
    expect(body.model).toBe("node-model");
    expect(body.stream).toBe(true);
    expect(init.headers["User-Agent"]).toBe(
      "deepseek-harness/0.2.2-rc.5 (+https://github.com/deepseek-ai/deepseek-harness)"
    );
    expect(init.headers.Authorization).toBe("Bearer upstream-key");

    // The gateway's own identity must not ride along.
    expect(init.headers["x-9r-cli-token"]).toBeUndefined();
  });

  it("falls back to the internal path when the node has no connection", async () => {
    const localDb = await import("@/lib/localDb");
    localDb.getProviderConnections.mockResolvedValueOnce([]);

    const result = await pingModelByKind("oc/node-model", "llm", "http://127.0.0.1:20127");
    expect(result.ok).toBe(true);

    const [url] = fetchMock.mock.calls.at(-1);
    expect(String(url)).toBe("http://127.0.0.1:20127/api/v1/chat/completions");
  });
});
