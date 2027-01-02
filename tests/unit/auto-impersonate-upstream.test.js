import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  detectHarnessFromHeaders,
  buildAutoImpersonatedHeaders,
  resolveAutoImpersonateEmulation,
  autoImpersonateRejectResponse,
  isTerminalErrorResponse,
} from "open-sse/services/harnessAutoImpersonate.js";
import { applyCompatibleNodeHeaders } from "open-sse/utils/compatibleNodeHeaders.js";
describe("BaseExecutor auto impersonation", () => {
  afterEach(() => {
    vi.doUnmock("../../open-sse/services/tlsEmulationClient.js");
    vi.doUnmock("../../open-sse/utils/proxyFetch.js");
    vi.resetModules();
  });

  async function runExecute(credentials, providerOverrides) {
    const calls = [];
    vi.doMock("../../open-sse/services/tlsEmulationClient.js", async (importOriginal) => {
      const actual = await importOriginal();
      return {
        ...actual,
        tlsEmulationFetch: (url, init, options) => {
          calls.push({ kind: "tls", init, options });
          return Promise.resolve(new Response("{}", { status: 200 }));
        },
      };
    });
    vi.doMock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => {
      const actual = await importOriginal();
      return {
        ...actual,
        proxyAwareFetch: async (url, options, proxyOptions) => {
          calls.push({ kind: "native", options, proxyOptions });
          if (options.directFetch) return options.directFetch(url, options, "");
          return new Response("{}", { status: 200 });
        },
      };
    });
    const { DefaultExecutor } = await import("../../open-sse/executors/default.js");
    const exec = new DefaultExecutor("openai-compatible-chat-auto");
    const result = await exec.execute({
      model: "test-model",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials,
      providerOverrides,
    });
    return { calls, result };
  }

  it("uses the harness TLS preset and canonical headers for a recognized harness", async () => {
    const { calls, result } = await runExecute({
      apiKey: "sk-test",
      providerSpecificData: {
        autoImpersonateUpstream: true,
        tlsEmulation: { preset: "grok" },
        customHeaders: [{ name: "X-Node", value: "yes" }],
      },
      rawHeaders: { "user-agent": "omp/19.9.1", "x-custom": "drop-me" },
    }, { headers: { "X-Global": "drop-me" } });

    expect(result.response.status).toBe(200);
    const tls = calls.find((c) => c.kind === "tls");
    expect(tls.options.emulation.tls?.alpnProtocols).toEqual(["HTTP1"]);
    const headers = calls[0].options.headers;
    expect(headers["User-Agent"]).toMatch(/^omp\//);
    expect(headers.Authorization).toBe("Bearer sk-test");
    expect(headers["X-Node"]).toBe("yes");
    expect(headers["X-Global"]).toBeUndefined();
    expect(headers["x-custom"]).toBeUndefined();
  });

  it("leaves native TLS and normal headers when the flag is off", async () => {
    const { calls } = await runExecute({
      apiKey: "sk-test",
      providerSpecificData: { tlsEmulation: { preset: "grok" }, customHeaders: [{ name: "X-Node", value: "yes" }] },
      rawHeaders: { "user-agent": "curl/8.0" },
    });
    const tls = calls.find((c) => c.kind === "tls");
    expect(tls.options.emulation).toEqual({ browser: "chrome_146", os: "macos" });
    expect(calls[0].options.headers["X-Node"]).toBe("yes");
    expect(calls[0].options.headers["User-Agent"]).toBeUndefined();
  });
});

describe("detectHarnessFromHeaders", () => {
  it("recognizes the two harness User-Agent families", () => {
    expect(detectHarnessFromHeaders({ "user-agent": "omp/19.9.1" })).toBe("omp");
    expect(detectHarnessFromHeaders({ "User-Agent": "opencode/latest/2.5.1/cli" })).toBe("opencode");
    expect(detectHarnessFromHeaders({ "user-agent": "deepseek-harness/0.2.2-rc.5 (+https://github.com/deepseek-ai/deepseek-harness)" })).toBeNull();
    expect(detectHarnessFromHeaders({ "user-agent": "HermesAgent/0.23.3" })).toBeNull();
  });

  it("returns null for unknown or missing User-Agents", () => {
    expect(detectHarnessFromHeaders({})).toBeNull();
    expect(detectHarnessFromHeaders({ "user-agent": "curl/8.0" })).toBeNull();
    expect(detectHarnessFromHeaders({ "user-agent": "Mozilla/5.0 omp/19.9.1" })).toBeNull();
    expect(detectHarnessFromHeaders(null)).toBeNull();
  });
});

describe("buildAutoImpersonatedHeaders", () => {
  const base = { "Content-Type": "application/json", Authorization: "Bearer upstream-key" };

  it("replaces the set with the harness canonical headers plus gateway auth", () => {
    const out = buildAutoImpersonatedHeaders(base, "omp", { "user-agent": "omp/1.0", authorization: "Bearer client" }, false);
    expect(out.Authorization).toBe("Bearer upstream-key");
    expect(out["Content-Type"]).toBe("application/json");
    expect(out["User-Agent"]).toMatch(/^omp\//);
    expect(out["Accept"]).toBe("text/event-stream");
    expect(out["x-session-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(Object.keys(out).some((k) => k.toLowerCase() === "authorization")).toBe(true);
    expect(Object.keys(out)).toHaveLength(5);
  });

  it("keeps client-sent session headers and generates missing ones", () => {
    const out = buildAutoImpersonatedHeaders(base, "opencode", {
      "user-agent": "opencode/latest/2.5.1/cli",
      "x-session-id": "client-session",
      "x-opencode-session": "client-session",
    }, false);
    expect(out["x-session-id"]).toBe("client-session");
    expect(out["x-opencode-session"]).toBe("client-session");
    expect(out["x-session-affinity"]).toMatch(/^ses_/);
    expect(out["x-opencode-client"]).toBe("cli");
  });

  it("with forwardAllHeaders, forwards every surviving client header and drops only the forward drop set", () => {
    const out = buildAutoImpersonatedHeaders(base, "omp", {
      "user-agent": "omp/18.0.0",
      accept: "application/json",
      "x-custom": "kept",
      "x-client-a": "a",
      "x-client-b": "b",
      "anthropic-version": "client-version",
      authorization: "Bearer client",
      "x-api-key": "client-key",
      "x-forwarded-for": "1.2.3.4",
      "cf-ray": "ray",
      "x-9r-real-ip": "1.2.3.4",
      "accept-encoding": "gzip",
    }, true);
    expect(out["user-agent"]).toBe("omp/18.0.0");
    expect(out["accept"]).toBe("application/json");
    expect(out["x-custom"]).toBe("kept");
    expect(out["x-client-a"]).toBe("a");
    expect(out["x-client-b"]).toBe("b");
    expect(out["anthropic-version"]).toBe("client-version");
    expect(out.Authorization).toBe("Bearer upstream-key");
    expect(out["x-api-key"]).toBeUndefined();
    expect(out["x-forwarded-for"]).toBeUndefined();
    expect(out["cf-ray"]).toBeUndefined();
    expect(out["x-9r-real-ip"]).toBeUndefined();
    expect(out["accept-encoding"]).toBeUndefined();
    // Identity headers are never generated under forward-all.
    expect(out["x-session-id"]).toBeUndefined();
  });

  it("with forwardAllHeaders, fills gateway headers the client did not send", () => {
    const out = buildAutoImpersonatedHeaders(
      { ...base, "anthropic-version": "2023-06-01" },
      "omp",
      { "user-agent": "omp/18.0.0" },
      true,
    );
    expect(out["user-agent"]).toBe("omp/18.0.0");
    expect(out["Content-Type"]).toBe("application/json");
    expect(out["anthropic-version"]).toBe("2023-06-01");
    expect(out.Authorization).toBe("Bearer upstream-key");
    expect(out["x-session-id"]).toBeUndefined();
  });
});

describe("resolveAutoImpersonateEmulation", () => {
  it("uses the harness TLS preset over the node setting", () => {
    const omp = resolveAutoImpersonateEmulation({ tlsEmulation: { preset: "grok" } }, "omp");
    expect(omp.tls?.alpnProtocols).toEqual(["HTTP1"]);
    expect(omp.browser).toBeUndefined();
  });

  it("returns null when no harness is given", () => {
    expect(resolveAutoImpersonateEmulation({ tlsEmulation: { preset: "grok" } }, null)).toBeNull();
  });
});

describe("autoImpersonateRejectResponse", () => {
  it("rejects unknown User-Agent with a 400 OpenAI body", async () => {
    const res = autoImpersonateRejectResponse({ autoImpersonateUpstream: true }, { "user-agent": "curl/8.0" }, "openai");
    expect(res.status).toBe(400);
    expect(isTerminalErrorResponse(res)).toBe(true);
    const body = await res.json();
    expect(body.error.code).toBe("harness_not_recognized");
  });

  it("rejects unknown User-Agent with a 400 Claude body", async () => {
    const res = autoImpersonateRejectResponse({ autoImpersonateUpstream: true }, {}, "claude");
    const body = await res.json();
    expect(body.type).toBe("error");
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.code).toBe("harness_not_recognized");
  });

  it("accepts a recognized harness and ignores nodes without the flag", () => {
    expect(autoImpersonateRejectResponse({ autoImpersonateUpstream: true }, { "user-agent": "omp/19.9.1" })).toBeNull();
    expect(autoImpersonateRejectResponse({}, { "user-agent": "curl/8.0" })).toBeNull();
    expect(autoImpersonateRejectResponse(null, { "user-agent": "curl/8.0" })).toBeNull();
  });
});

describe("applyCompatibleNodeHeaders with auto impersonate", () => {
  it("keeps client identity headers under forward all while honoring {remove}", () => {
    const headers = { "Content-Type": "application/json", Authorization: "Bearer upstream" };
    const credentials = {
      providerSpecificData: {
        autoImpersonateUpstream: true,
        forwardAllHeaders: true,
        customHeaders: [{ name: "x-forwarded-for", value: "{remove}" }, { name: "X-Added", value: "yes" }],
        fallbackHeaders: [{ name: "user-agent", value: "omp/19.9.1" }],
      },
      rawHeaders: {
        "user-agent": "opencode/latest/2.5.1/cli",
        "x-opencode-session": "ses_abc",
        "x-custom": "kept",
        "x-forwarded-for": "1.2.3.4",
        "x-api-key": "client-key",
      },
    };
    const out = applyCompatibleNodeHeaders(headers, credentials, credentials.rawHeaders);
    expect(out["user-agent"]).toMatch(/^opencode\//);
    expect(out["x-opencode-session"]).toBe("ses_abc");
    expect(out["x-custom"]).toBe("kept");
    expect(out["X-Added"]).toBe("yes");
    expect(out["x-forwarded-for"]).toBeUndefined();
    expect(out["x-api-key"]).toBeUndefined();
    expect(out.Authorization).toBe("Bearer upstream");
  });

  it("applies custom and rename rules after impersonating", () => {
    const headers = { "Content-Type": "application/json", Authorization: "Bearer upstream" };
    const credentials = {
      providerSpecificData: {
        autoImpersonateUpstream: true,
        customHeaders: [{ name: "X-Added", value: "yes" }, { name: "Accept", value: "{remove}" }],
        renameHeaders: [{ name: "User-Agent", value: "X-Client" }],
      },
      rawHeaders: { "user-agent": "omp/19.9.1" },
    };
    const out = applyCompatibleNodeHeaders(headers, credentials, credentials.rawHeaders);
    expect(out["X-Added"]).toBe("yes");
    expect(out["X-Client"]).toMatch(/^omp\//);
    expect(out["User-Agent"]).toBeUndefined();
    expect(out["Accept"]).toBeUndefined();
  });

  it("leaves the normal header pipeline alone when the flag is off", () => {
    const headers = { "Content-Type": "application/json" };
    const credentials = {
      providerSpecificData: { customHeaders: [{ name: "X-Added", value: "yes" }] },
      rawHeaders: { "user-agent": "curl/8.0" },
    };
    const out = applyCompatibleNodeHeaders(headers, credentials, credentials.rawHeaders);
    expect(out["X-Added"]).toBe("yes");
  });
});

describe("auto impersonation TLS failure is terminal", () => {
  afterEach(() => {
    vi.doUnmock("../../open-sse/services/tlsEmulationClient.js");
    vi.doUnmock("../../open-sse/utils/proxyFetch.js");
    vi.resetModules();
  });

  it("returns 503 with the terminal-error header when wreq-js is unavailable", async () => {
    vi.doMock("../../open-sse/services/tlsEmulationClient.js", async (importOriginal) => {
      const actual = await importOriginal();
      return {
        ...actual,
        tlsEmulationFetch: () => {
          const err = new actual.TlsEmulationUnavailableError("wreq-js missing");
          return Promise.reject(err);
        },
      };
    });
    const { DefaultExecutor } = await import("../../open-sse/executors/default.js");
    const exec = new DefaultExecutor("openai-compatible-chat-auto2");
    const result = await exec.execute({
      model: "m",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: {
        apiKey: "sk-test",
        providerSpecificData: { autoImpersonateUpstream: true },
        rawHeaders: { "user-agent": "omp/19.9.1" },
      },
    });
    expect(result.response.status).toBe(503);
    expect(result.response.headers.get("x-9r-terminal-error")).toBe("1");
    expect((await result.response.json()).error.code).toBe("tls_emulation_unavailable");
  });
});

describe("autoImpersonateUpstream API propagation", () => {
  let adapter;
  let cleanup = () => {};
  const originalDataDir = process.env.DATA_DIR;

  async function setup() {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-auto-impersonate-api-"));
    process.env.DATA_DIR = tempDir;
    vi.resetModules();
    vi.doMock("next/server", () => ({
      NextResponse: {
        json(body, init = {}) {
          return new Response(JSON.stringify(body), { status: init.status || 200 });
        },
      },
    }));
    vi.doMock("@/dashboardGuard", () => ({ requireDashboardApiAccess: async () => null }));
    const { POST: POST_CONN } = await import("@/app/api/providers/route.js");
    const { POST: POST_NODE } = await import("@/app/api/provider-nodes/route.js");
    const { PUT } = await import("@/app/api/provider-nodes/[id]/route.js");
    const { createProviderNode, getProviderConnections, getProviderNodeById } = await import("@/models/index.js");
    const { getAdapter } = await import("@/lib/db/driver.js");
    adapter = await getAdapter();
    return { POST_CONN, POST_NODE, PUT, createProviderNode, getProviderConnections, getProviderNodeById,
      cleanup() { fs.rmSync(tempDir, { recursive: true, force: true }); } };
  }

  afterEach(() => {
    try { adapter?.close?.(); adapter?.dispose?.(); } catch { /* best effort */ }
    adapter = null;
    try { globalThis._dbAdapter = { instance: null, initPromise: null, logged: false }; } catch {}
    vi.doUnmock("next/server");
    vi.doUnmock("@/dashboardGuard");
    vi.resetModules(); vi.clearAllMocks();
    cleanup(); cleanup = () => {};
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });

  const nodeReq = (body) => new Request("https://9router.local/api/provider-nodes", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const connReq = (provider) => new Request("https://9router.local/api/providers", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider, apiKey: "k", name: "C1" }),
  });
  const putReq = (body) => new Request("https://9router.local/api/provider-nodes/x", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });

  it("node POST stores the flag and new connections inherit it", async () => {
    const ctx = await setup(); cleanup = ctx.cleanup;
    for (const [type, extra] of [
      ["openai-compatible", { apiType: "chat" }],
      ["anthropic-compatible", {}],
      ["custom-embedding", {}],
    ]) {
      const res = await ctx.POST_NODE(nodeReq({
        type, name: `N-${type}`, prefix: `p-${type}`, baseUrl: "https://x/v1", autoImpersonateUpstream: true, ...extra,
      }));
      expect(res.status).toBe(201);
      const { node } = await res.json();
      expect(node.autoImpersonateUpstream).toBe(true);
      const connRes = await ctx.POST_CONN(connReq(node.id));
      expect(connRes.status).toBe(201);
      const conns = await ctx.getProviderConnections({ provider: node.id });
      expect(conns[0].providerSpecificData.autoImpersonateUpstream).toBe(true);
    }
  });

  it("PUT toggles the flag on the node and existing connections", async () => {
    const ctx = await setup(); cleanup = ctx.cleanup;
    const node = await ctx.createProviderNode({
      id: "openai-compatible-chat-ai1", type: "openai-compatible",
      name: "N", prefix: "ai1", apiType: "chat", baseUrl: "https://x/v1",
    });
    await ctx.POST_CONN(connReq(node.id));
    const res = await ctx.PUT(putReq({
      name: "N", prefix: "ai1", apiType: "chat", baseUrl: "https://x/v1", autoImpersonateUpstream: true,
    }), { params: Promise.resolve({ id: node.id }) });
    expect(res.status).toBe(200);
    const stored = await ctx.getProviderNodeById(node.id);
    expect(stored.autoImpersonateUpstream).toBe(true);
    const conns = await ctx.getProviderConnections({ provider: node.id });
    expect(conns[0].providerSpecificData.autoImpersonateUpstream).toBe(true);

    const off = await ctx.PUT(putReq({
      name: "N", prefix: "ai1", apiType: "chat", baseUrl: "https://x/v1", autoImpersonateUpstream: false,
    }), { params: Promise.resolve({ id: node.id }) });
    expect(off.status).toBe(200);
    expect((await ctx.getProviderNodeById(node.id)).autoImpersonateUpstream).toBe(false);
    const conns2 = await ctx.getProviderConnections({ provider: node.id });
    expect(conns2[0].providerSpecificData.autoImpersonateUpstream).toBe(false);
  });
});
