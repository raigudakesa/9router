import { describe, it, expect, beforeEach } from "vitest";
import http from "node:http";
import { acquireConnectionSlot, readLimits, releaseOnResponseComplete, __resetRateLimiter } from "open-sse/services/rateLimiter.js";
import { applyForwardAllHeaders } from "open-sse/utils/headerTemplate.js";
import { applyCompatibleNodeHeaders } from "open-sse/utils/compatibleNodeHeaders.js";
import { DefaultExecutor } from "open-sse/executors/default.js";
import { normalizeNodeLimits } from "@/lib/customHeaders.js";

beforeEach(() => __resetRateLimiter());

describe("readLimits", () => {
  it("treats null/0/absent as Auto", () => {
    expect(readLimits({})).toEqual({ maxConcurrency: null, requestsPerMinute: null });
    expect(readLimits({ maxConcurrency: 0, requestsPerMinute: -5 })).toEqual({ maxConcurrency: null, requestsPerMinute: null });
  });

  it("reads positive integers", () => {
    expect(readLimits({ maxConcurrency: 2, requestsPerMinute: 60 })).toEqual({ maxConcurrency: 2, requestsPerMinute: 60 });
  });
});

describe("acquireConnectionSlot", () => {
  it("allows up to maxConcurrency, queues the rest, and serves the waiter when a slot frees", async () => {
    const limits = { maxConcurrency: 1, requestsPerMinute: null };
    const first = await acquireConnectionSlot("c1", limits);
    expect(first.ok).toBe(true);
    const waiting = acquireConnectionSlot("c1", limits, { maxWaitMs: 5000 });
    first.release();
    expect(await waiting).toMatchObject({ ok: true });
  });

  it("serves waiters in arrival order", async () => {
    const limits = { maxConcurrency: 1, requestsPerMinute: null };
    const held = await acquireConnectionSlot("c5", limits);
    const order = [];
    const second = acquireConnectionSlot("c5", limits, { maxWaitMs: 5000 }).then((r) => { order.push("second"); return r; });
    const third = acquireConnectionSlot("c5", limits, { maxWaitMs: 5000 }).then((r) => { order.push("third"); return r; });
    held.release();
    const r2 = await second;
    r2.release();
    const r3 = await third;
    r3.release();
    expect(order).toEqual(["second", "third"]);
  });

  it("reports the reason after the wait expires", async () => {
    const limits = { maxConcurrency: 1, requestsPerMinute: null };
    const held = await acquireConnectionSlot("c6", limits);
    const result = await acquireConnectionSlot("c6", limits, { maxWaitMs: 30 });
    expect(result).toMatchObject({ ok: false, reason: "concurrency" });
    held.release();
  });

  it("does not hold a slot when the client aborts while waiting", async () => {
    const limits = { maxConcurrency: 1, requestsPerMinute: null };
    const held = await acquireConnectionSlot("c7", limits);
    const controller = new AbortController();
    const waiting = acquireConnectionSlot("c7", limits, { signal: controller.signal, maxWaitMs: 5000 });
    controller.abort();
    expect(await waiting).toMatchObject({ ok: false, aborted: true });
    held.release();
    expect(await acquireConnectionSlot("c7", limits, { maxWaitMs: 5000 })).toMatchObject({ ok: true });
  });

  it("blocks on rpm within the window", async () => {
    const limits = { maxConcurrency: null, requestsPerMinute: 1 };
    const first = await acquireConnectionSlot("c2", limits);
    expect(first.ok).toBe(true);
    first.release();
    const second = await acquireConnectionSlot("c2", limits, { maxWaitMs: 30 });
    expect(second).toMatchObject({ ok: false, reason: "rpm" });
  });

  it("counts per connection, not globally", async () => {
    const limits = { maxConcurrency: 1, requestsPerMinute: null };
    expect((await acquireConnectionSlot("c3", limits)).ok).toBe(true);
    expect((await acquireConnectionSlot("c4", limits)).ok).toBe(true);
  });
});

describe("releaseOnResponseComplete", () => {
  it("releases after the body is consumed", async () => {
    let released = false;
    const response = new Response("hello", { status: 200 });
    const wrapped = releaseOnResponseComplete(response, () => { released = true; });
    expect(released).toBe(false);
    expect(await wrapped.text()).toBe("hello");
    expect(released).toBe(true);
  });

  it("releases immediately when there is no body", () => {
    let released = false;
    releaseOnResponseComplete(null, () => { released = true; });
    expect(released).toBe(true);
  });
});

describe("applyForwardAllHeaders", () => {
  it("drops auth, cookie, hop-by-hop and accept-encoding", () => {
    const out = applyForwardAllHeaders({}, {
      authorization: "Bearer client",
      cookie: "a=b",
      "accept-encoding": "gzip",
      host: "localhost:20128",
      connection: "keep-alive",
      "x-session-id": "sess-1",
      "user-agent": "my-client",
    });
    expect(out).toEqual({ "x-session-id": "sess-1", "user-agent": "my-client" });
  });

  it("never forwards 9Router's own x-9r gateway headers", () => {
    const out = applyForwardAllHeaders({}, {
      "x-9r-real-ip": "127.0.0.1",
      "x-9r-peer-token": "secret",
      "x-9r-via-proxy": "1",
      "x-9r-cli-token": "cli",
      "x-session-id": "sess-1",
    });
    expect(out).toEqual({ "x-session-id": "sess-1" });
  });

  it("drops x-forwarded-, cf- and cdn- header families", () => {
    const out = applyForwardAllHeaders({}, {
      "x-forwarded-for": "203.0.113.9",
      "x-forwarded-host": "evil.example",
      "x-forwarded-proto": "https",
      "x-forwarded-port": "443",
      "cf-connecting-ip": "203.0.113.9",
      "cf-ray": "8abc",
      "CF-IPCountry": "ID",
      "cdn-loop": "cloudflare",
      "cdn-cache": "HIT",
      "x-session-id": "sess-1",
      "x-9router-token-saver": "on",
    });
    expect(out).toEqual({ "x-session-id": "sess-1", "x-9router-token-saver": "on" });
  });

  it("keeps base headers when nothing is forwarded", () => {
    const out = applyForwardAllHeaders({}, null);
    expect(out).toEqual({});
  });
});

describe("applyCompatibleNodeHeaders", () => {
  it("forward-all replaces the set but keeps gateway auth/content-type", () => {
    const headers = { "Content-Type": "application/json", Authorization: "Bearer upstream" };
    const credentials = {
      providerSpecificData: { forwardAllHeaders: true },
      rawHeaders: { authorization: "Bearer client", "x-custom": "v", accept: "application/json" },
    };
    const out = applyCompatibleNodeHeaders(headers, credentials, credentials.rawHeaders);
    expect(out["x-custom"]).toBe("v");
    expect(out.Authorization).toBe("Bearer upstream");
    expect(Object.keys(out).filter((k) => k.toLowerCase() === "authorization")).toHaveLength(1);
  });

  it("fallback fills a gap and custom {remove} deletes", () => {
    const headers = { "Content-Type": "application/json", "X-Keep": "1" };
    const credentials = {
      providerSpecificData: {
        forwardAllHeaders: true,
        fallbackHeaders: [{ name: "X-Missing", value: "fallback" }],
        customHeaders: [{ name: "X-Keep", value: "{remove}" }],
      },
      rawHeaders: { "x-sent": "yes" },
    };
    const out = applyCompatibleNodeHeaders(headers, credentials, credentials.rawHeaders);
    expect(out["X-Missing"]).toBe("fallback");
    expect(out["X-Keep"]).toBeUndefined();
    expect(out["x-sent"]).toBe("yes");
  });

  it("rename rules still apply", () => {
    const headers = { "Content-Type": "application/json", "X-Client": "old" };
    const credentials = {
      providerSpecificData: { renameHeaders: [{ name: "X-Client", value: "X-Upstream" }] },
      rawHeaders: {},
    };
    const out = applyCompatibleNodeHeaders(headers, credentials, credentials.rawHeaders);
    expect(out["X-Upstream"]).toBe("old");
    expect(out["X-Client"]).toBeUndefined();
  });

  it("forwarded client headers win over same-name fallbacks; authorization still comes from the connection", () => {
    const headers = { "Content-Type": "application/json", Authorization: "Bearer upstream", "x-session-id": "base" };
    const credentials = {
      providerSpecificData: {
        forwardAllHeaders: true,
        fallbackHeaders: [
          { name: "User-Agent", value: "omp/19.4.1" },
          { name: "x-session-id", value: "{uuid_v4}" },
        ],
      },
      rawHeaders: {
        authorization: "Bearer client",
        "user-agent": "Claude-Code/2.1.0",
        "x-session-id": "sess-123",
      },
    };
    const out = applyCompatibleNodeHeaders(headers, credentials, credentials.rawHeaders);
    expect(out["user-agent"]).toBe("Claude-Code/2.1.0");
    expect(out["x-session-id"]).toBe("sess-123");
    expect(Object.keys(out).filter((k) => k.toLowerCase() === "authorization")).toEqual(["Authorization"]);
    expect(out.Authorization).toBe("Bearer upstream");
  });

  it("fallback fills a name the client did not send; synthetic runtime UA counts as absent", () => {
    const headers = { "Content-Type": "application/json", Authorization: "Bearer upstream" };
    const credentials = {
      providerSpecificData: {
        forwardAllHeaders: true,
        fallbackHeaders: [
          { name: "User-Agent", value: "omp/19.4.1" },
          { name: "x-session-id", value: "{uuid_v4}" },
        ],
      },
      rawHeaders: { "user-agent": "undici/6.19.2", accept: "application/json" },
    };
    const out = applyCompatibleNodeHeaders(headers, credentials, credentials.rawHeaders);
    expect(out["User-Agent"]).toBe("omp/19.4.1");
    expect(Object.keys(out).filter((k) => k.toLowerCase() === "user-agent")).toHaveLength(1);
    expect(out["x-session-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("blank forwarded value counts as absent and is not sent when no fallback exists", () => {
    const headers = { "Content-Type": "application/json", Authorization: "Bearer upstream" };
    const credentials = {
      providerSpecificData: { forwardAllHeaders: true, fallbackHeaders: [{ name: "x-session-id", value: "fb" }] },
      rawHeaders: { "x-session-id": "  ", "x-blank": " ", "x-real": "v" },
    };
    const out = applyCompatibleNodeHeaders(headers, credentials, credentials.rawHeaders);
    expect(out["x-session-id"]).toBe("fb");
    expect(Object.keys(out).map((k) => k.toLowerCase())).not.toContain("x-blank");
    expect(out["x-real"]).toBe("v");
  });

  it("Request Headers still override and {remove} deletes a forwarded header", () => {
    const headers = { "Content-Type": "application/json", Authorization: "Bearer upstream" };
    const credentials = {
      providerSpecificData: {
        forwardAllHeaders: true,
        customHeaders: [
          { name: "X-Fixed", value: "fixed" },
          { name: "sec-fetch-mode", value: "{remove}" },
          { name: "Accept", value: "application/json" },
        ],
      },
      rawHeaders: { "x-fixed": "client", "sec-fetch-mode": "cors", accept: "text/plain" },
    };
    const out = applyCompatibleNodeHeaders(headers, credentials, credentials.rawHeaders);
    expect(Object.keys(out).filter((k) => k.toLowerCase() === "x-fixed")).toEqual(["X-Fixed"]);
    expect(out["X-Fixed"]).toBe("fixed");
    expect(Object.keys(out).map((k) => k.toLowerCase())).not.toContain("sec-fetch-mode");
    expect(out.Accept).toBe("application/json");
    expect(Object.keys(out).filter((k) => k.toLowerCase() === "accept")).toHaveLength(1);
  });

  it("unresolvable Request Header keeps the forwarded client value and skips its fallback", () => {
    const headers = { "Content-Type": "application/json", Authorization: "Bearer upstream" };
    const credentials = {
      providerSpecificData: {
        forwardAllHeaders: true,
        customHeaders: [{ name: "X-Foo", value: "{forward:X-Bar}" }],
        fallbackHeaders: [{ name: "X-Foo", value: "fallback" }],
      },
      rawHeaders: { "x-foo": "client-val" },
    };
    const out = applyCompatibleNodeHeaders(headers, credentials, credentials.rawHeaders);
    expect(out["x-foo"]).toBe("client-val");
    expect(Object.keys(out).filter((k) => k.toLowerCase() === "x-foo")).toHaveLength(1);
    expect(Object.values(out)).not.toContain("fallback");
  });

  it("a gateway base header is not counted as client-sent, so its fallback still applies", () => {
    const headers = { "Content-Type": "application/json", Authorization: "Bearer upstream", Accept: "text/event-stream" };
    const credentials = {
      providerSpecificData: {
        forwardAllHeaders: true,
        fallbackHeaders: [{ name: "Accept", value: "application/json" }],
      },
      rawHeaders: { "x-sent": "yes" },
    };
    const out = applyCompatibleNodeHeaders(headers, credentials, credentials.rawHeaders);
    expect(out.Accept).toBe("application/json");
    expect(Object.keys(out).filter((k) => k.toLowerCase() === "accept")).toHaveLength(1);
  });

  it("fallback Authorization still overrides the connection key while client auth is dropped", () => {
    const headers = { "Content-Type": "application/json", Authorization: "Bearer upstream" };
    const credentials = {
      providerSpecificData: {
        forwardAllHeaders: true,
        fallbackHeaders: [{ name: "Authorization", value: "Bearer fallback-key" }],
      },
      rawHeaders: { authorization: "Bearer client" },
    };
    const out = applyCompatibleNodeHeaders(headers, credentials, credentials.rawHeaders);
    expect(out.Authorization).toBe("Bearer fallback-key");
    expect(Object.keys(out).filter((k) => k.toLowerCase() === "authorization")).toHaveLength(1);
  });

  it("explicit {forward:Authorization} still reads the raw client header", () => {
    const headers = { "Content-Type": "application/json", Authorization: "Bearer upstream" };
    const credentials = {
      providerSpecificData: {
        forwardAllHeaders: true,
        customHeaders: [{ name: "Authorization", value: "{forward:Authorization}" }],
      },
      rawHeaders: { authorization: "Bearer client" },
    };
    const out = applyCompatibleNodeHeaders(headers, credentials, credentials.rawHeaders);
    expect(out.Authorization).toBe("Bearer client");
    expect(Object.keys(out).filter((k) => k.toLowerCase() === "authorization")).toHaveLength(1);
  });
});

describe("forward all headers wire", () => {
  it("sends the client UA upstream instead of the fallback, and the fallback when the client UA is synthetic", async () => {
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers);
      req.resume();
      req.on("end", () => res.end("data: [DONE]\n\n"));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const ex = new DefaultExecutor("openai-compatible-chat-wire");
    const providerSpecificData = {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiType: "chat",
      forwardAllHeaders: true,
      fallbackHeaders: [{ name: "User-Agent", value: "omp/19.4.1" }],
      customHeaders: [{ name: "sec-fetch-mode", value: "{remove}" }],
    };
    try {
      for (const rawHeaders of [
        { "user-agent": "Claude-Code/2.1.0", "sec-fetch-mode": "cors", "x-session-id": "sess-9" },
        { "user-agent": "undici/6.19.2", "x-session-id": "sess-9" },
      ]) {
        const result = await ex.execute({
          model: "m",
          body: { messages: [{ role: "user", content: "hi" }] },
          stream: true,
          credentials: { apiKey: "sk-test", providerSpecificData, rawHeaders },
        });
        await result.response.text();
      }
      expect(seen[0]["user-agent"]).toBe("Claude-Code/2.1.0");
      expect(seen[0]["sec-fetch-mode"]).toBeUndefined();
      expect(seen[0]["x-session-id"]).toBe("sess-9");
      expect(seen[0].authorization).toBe("Bearer sk-test");
      expect(seen[1]["user-agent"]).toBe("omp/19.4.1");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("normalizeNodeLimits", () => {
  it("accepts null/empty as Auto and rejects 0, negatives, decimals", () => {
    expect(normalizeNodeLimits({})).toMatchObject({ maxConcurrency: null, requestsPerMinute: null, forwardAllHeaders: false, error: null });
    expect(normalizeNodeLimits({ maxConcurrency: 0 }).error).toBeTruthy();
    expect(normalizeNodeLimits({ maxConcurrency: -1 }).error).toBeTruthy();
    expect(normalizeNodeLimits({ requestsPerMinute: 1.5 }).error).toBeTruthy();
    expect(normalizeNodeLimits({ maxConcurrency: 1001 }).error).toBeTruthy();
    expect(normalizeNodeLimits({ maxConcurrency: 5, requestsPerMinute: 100, forwardAllHeaders: true })).toMatchObject({
      maxConcurrency: 5, requestsPerMinute: 100, forwardAllHeaders: true, error: null,
    });
  });
});
