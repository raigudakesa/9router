import { describe, it, expect } from "vitest";
import { DefaultExecutor } from "open-sse/executors/default.js";
import { applyHeaderOverrides, collectRemoveHeaders, splitTransportHeaders, applyHeaderRenames, resolveTransportCasing } from "open-sse/utils/headerTemplate.js";
import { __clearHeaderCache } from "open-sse/utils/headerCache.js";
import { beforeEach } from "vitest";
beforeEach(() => __clearHeaderCache());

const BASE = "https://api.example.com/v1";
function creds(customHeaders, extra = {}) {
  return { apiKey: "sk-test", providerSpecificData: { baseUrl: BASE, apiType: "chat", customHeaders }, ...extra };
}

describe("DefaultExecutor buildHeaders — custom headers", () => {
  it("adds a new custom header", () => {
    const ex = new DefaultExecutor("openai-compatible-chat-x");
    const h = ex.buildHeaders(creds([{ name: "X-Trace", value: "abc" }]), true);
    expect(h["X-Trace"]).toBe("abc");
  });

  it("overrides a preset header case-insensitively (no duplicate)", () => {
    const ex = new DefaultExecutor("openai-compatible-chat-x");
    const h = ex.buildHeaders(creds([{ name: "content-type", value: "text/custom" }]), true);
    const keys = Object.keys(h).filter((k) => k.toLowerCase() === "content-type");
    expect(keys).toHaveLength(1);
    expect(h[keys[0]]).toBe("text/custom");
  });

  it("can override Authorization (auth override allowed by design)", () => {
    const ex = new DefaultExecutor("openai-compatible-chat-x");
    const h = ex.buildHeaders(creds([{ name: "Authorization", value: "Bearer overridden" }]), true);
    const keys = Object.keys(h).filter((k) => k.toLowerCase() === "authorization");
    expect(keys).toHaveLength(1);
    expect(h[keys[0]]).toBe("Bearer overridden");
  });

  it("{remove} deletes a preset header entirely (case-insensitive, nothing sent)", () => {
    const ex = new DefaultExecutor("openai-compatible-chat-x");
    const h = ex.buildHeaders(creds([{ name: "content-type", value: "{remove}" }]), true);
    const keys = Object.keys(h).filter((k) => k.toLowerCase() === "content-type");
    expect(keys).toHaveLength(0);
  });

  it("{remove} on a non-existent header is a no-op (header simply absent)", () => {
    const ex = new DefaultExecutor("openai-compatible-chat-x");
    const h = ex.buildHeaders(creds([{ name: "X-Absent", value: "{remove}" }]), true);
    const keys = Object.keys(h).filter((k) => k.toLowerCase() === "x-absent");
    expect(keys).toHaveLength(0);
  });

  it("can override Accept (applied after stream Accept line)", () => {
    const ex = new DefaultExecutor("openai-compatible-chat-x");
    const h = ex.buildHeaders(creds([{ name: "Accept", value: "application/json" }]), true);
    const keys = Object.keys(h).filter((k) => k.toLowerCase() === "accept");
    expect(keys).toHaveLength(1);
    expect(h[keys[0]]).toBe("application/json");
  });

  it("resolves a dynamic tag", () => {
    const ex = new DefaultExecutor("openai-compatible-chat-x");
    const h = ex.buildHeaders(creds([{ name: "X-Session", value: "sess_{ralpha_num:26}" }]), true);
    expect(h["X-Session"]).toMatch(/^sess_[a-zA-Z0-9]{26}$/);
  });

  it("no customHeaders → base headers intact", () => {
    const ex = new DefaultExecutor("openai-compatible-chat-x");
    const h = ex.buildHeaders(creds(undefined), true);
    expect(h["Content-Type"]).toBe("application/json");
    expect(h.Authorization).toBe("Bearer sk-test");
  });

  it("fail-open: a resolver throw leaves base headers intact", () => {
    const ex = new DefaultExecutor("openai-compatible-chat-x");
    // An array whose element access throws → forces resolveCustomHeaders to throw
    // inside buildHeaders' try, exercising the fail-open catch.
    const bad = [];
    Object.defineProperty(bad, 0, { enumerable: true, get() { throw new Error("boom"); } });
    bad.length = 1;
    const h = ex.buildHeaders(creds(bad), true);
    expect(h["Content-Type"]).toBe("application/json");
    expect(h.Authorization).toBe("Bearer sk-test");
  });
});

describe("DefaultExecutor buildHeaders — persistence", () => {
  it("persistent header (ttlMinutes 0) is identical across two calls, same connection", () => {
    const ex = new DefaultExecutor("openai-compatible-chat-x");
    const c = creds([{ name: "X-Session", value: "{ralpha_num:26}", ttlMinutes: 0 }], { connectionId: "conn-1" });
    const h1 = ex.buildHeaders(c, true);
    const h2 = ex.buildHeaders(c, true);
    expect(h1["X-Session"]).toMatch(/^[a-zA-Z0-9]{26}$/);
    expect(h2["X-Session"]).toBe(h1["X-Session"]);
  });

  it("non-persistent header (no ttlMinutes) varies across calls", () => {
    const ex = new DefaultExecutor("openai-compatible-chat-x");
    const c = creds([{ name: "X-Session", value: "{ralpha_num:26}" }], { connectionId: "conn-1" });
    const a = ex.buildHeaders(c, true)["X-Session"];
    const b = ex.buildHeaders(c, true)["X-Session"];
    expect(a).not.toBe(b); // 26 random chars colliding is effectively impossible
  });

  it("different connectionId → different persistent value", () => {
    const ex = new DefaultExecutor("openai-compatible-chat-x");
    const h1 = ex.buildHeaders(creds([{ name: "X-Session", value: "{ralpha_num:26}", ttlMinutes: 0 }], { connectionId: "conn-1" }), true);
    const h2 = ex.buildHeaders(creds([{ name: "X-Session", value: "{ralpha_num:26}", ttlMinutes: 0 }], { connectionId: "conn-2" }), true);
    expect(h2["X-Session"]).not.toBe(h1["X-Session"]);
  });

  it("does not cache a persistent header when connection identity is absent (connId=default)", () => {
    const ex = new DefaultExecutor("openai-compatible-chat-x");
    // creds() default extra has no connectionId/email/id
    const c = creds([{ name: "X-Session", value: "{ralpha_num:26}", ttlMinutes: 0 }]);
    const a = ex.buildHeaders(c, true)["X-Session"];
    const b = ex.buildHeaders(c, true)["X-Session"];
    expect(a).not.toBe(b);
  });

  it("timed-expiry regenerates through the executor with an injected clock", () => {
    const ex = new DefaultExecutor("openai-compatible-chat-x");
    let t = 1000;
    const mk = () => creds([{ name: "X-Session", value: "{ralpha_num:26}", ttlMinutes: 5 }], { connectionId: "conn-exp", _nowForTest: () => t });
    const a = ex.buildHeaders(mk(), true)["X-Session"];
    t = 1000 + 4 * 60000; // within 5 min → cached
    const b = ex.buildHeaders(mk(), true)["X-Session"];
    expect(b).toBe(a);
    t = 1000 + 6 * 60000; // past 5 min → regenerate
    const c2 = ex.buildHeaders(mk(), true)["X-Session"];
    expect(c2).not.toBe(a);
  });
});

describe("applyHeaderOverrides — provider settings overrides", () => {
  it("replaces Accept case-insensitively instead of duplicating it", () => {
    const ex = new DefaultExecutor("openai-compatible-chat-x");
    const built = ex.buildHeaders(creds(undefined), true);
    applyHeaderOverrides(built, { accept: "application/json" });
    const keys = Object.keys(built).filter((k) => k.toLowerCase() === "accept");
    expect(keys).toHaveLength(1);
    expect(built[keys[0]]).toBe("application/json");
  });

  it("drops a header when the override value is {remove}", () => {
    const ex = new DefaultExecutor("openai-compatible-chat-x");
    const built = ex.buildHeaders(creds(undefined), true);
    applyHeaderOverrides(built, { Accept: "{remove}" });
    expect(Object.keys(built).filter((k) => k.toLowerCase() === "accept")).toHaveLength(0);
  });
});

describe("collectRemoveHeaders — {remove} names for transport stripping", () => {
  it("reads node customHeaders rows", () => {
    expect(collectRemoveHeaders([{ name: "sec-fetch-mode", value: "{remove}" }, { name: "X-Keep", value: "1" }]))
      .toEqual(["sec-fetch-mode"]);
  });

  it("reads a provider override map, trimming surrounding whitespace", () => {
    expect(collectRemoveHeaders({ Accept: " {remove} ", "X-Keep": "1" })).toEqual(["Accept"]);
  });

  it("returns nothing for a non-remove set", () => {
    expect(collectRemoveHeaders([{ name: "X", value: "pre {remove}" }])).toEqual([]);
    expect(collectRemoveHeaders(undefined)).toEqual([]);
  });
});

describe("transport strip — headers fetch injects itself", () => {
  it("removes sec-fetch-mode and accept from the outgoing header set", async () => {
    const { stripHeadersForTest } = await import("open-sse/utils/proxyFetch.js");
    const out = stripHeadersForTest({ "sec-fetch-mode": "cors", accept: "*/*", "user-agent": "undici" }, ["Sec-Fetch-Mode", "accept"]);
    expect(out).toEqual({ "user-agent": "undici" });
  });

  it("is a no-op with no names", async () => {
    const { stripHeadersForTest } = await import("open-sse/utils/proxyFetch.js");
    const input = { accept: "*/*" };
    expect(stripHeadersForTest(input, [])).toBe(input);
  });
});

describe("DefaultExecutor buildHeaders — {forward:Name}", () => {
  const ex = () => new DefaultExecutor("openai-compatible-chat-x");

  it("forwards the inbound client header value upstream", () => {
    const c = creds([{ name: "X-Trace", value: "{forward:x-session-id}" }], { rawHeaders: { "x-session-id": "abc-123" } });
    expect(ex().buildHeaders(c, true)["X-Trace"]).toBe("abc-123");
  });

  it("omits the header entirely when the source is absent", () => {
    const c = creds([{ name: "X-Trace", value: "{forward:x-session-id}" }], { rawHeaders: {} });
    const h = ex().buildHeaders(c, true);
    expect(Object.keys(h).map((k) => k.toLowerCase())).not.toContain("x-trace");
  });

  it("is not persisted/cached even with ttlMinutes set (per-request value)", () => {
    const mk = (sid) => creds([{ name: "X-Trace", value: "{forward:x-session-id}", ttlMinutes: 0 }], {
      connectionId: "conn-1",
      rawHeaders: { "x-session-id": sid },
    });
    const h1 = ex().buildHeaders(mk("a"), true);
    const h2 = ex().buildHeaders(mk("b"), true);
    expect(h1["X-Trace"]).toBe("a");
    expect(h2["X-Trace"]).toBe("b");
  });
});

describe("DefaultExecutor buildHeaders — fallbackHeaders", () => {
  const ex = () => new DefaultExecutor("openai-compatible-chat-x");

  it("sends the fallback when the forwarded source header is absent", () => {
    const c = {
      apiKey: "sk-test",
      providerSpecificData: {
        baseUrl: BASE,
        apiType: "chat",
        customHeaders: [{ name: "X-Trace", value: "{forward:x-session-id}" }],
        fallbackHeaders: [{ name: "X-Trace", value: "default-trace" }],
      },
      rawHeaders: {},
    };
    expect(ex().buildHeaders(c, true)["X-Trace"]).toBe("default-trace");
  });

  it("prefers the primary forwarded value when present", () => {
    const c = {
      apiKey: "sk-test",
      providerSpecificData: {
        baseUrl: BASE,
        apiType: "chat",
        customHeaders: [{ name: "X-Trace", value: "{forward:x-session-id}" }],
        fallbackHeaders: [{ name: "X-Trace", value: "default-trace" }],
      },
      rawHeaders: { "x-session-id": "abc" },
    };
    expect(ex().buildHeaders(c, true)["X-Trace"]).toBe("abc");
  });

  it("works with no customHeaders at all (fallback-only list)", () => {
    const c = {
      apiKey: "sk-test",
      providerSpecificData: { baseUrl: BASE, apiType: "chat", fallbackHeaders: [{ name: "X-Default", value: "d" }] },
    };
    expect(ex().buildHeaders(c, true)["X-Default"]).toBe("d");
  });
});

describe("splitTransportHeaders — names the transport owns", () => {
  it("pulls host out of the fetch set and returns it to force at dispatch", () => {
    const headers = { "Content-Type": "application/json", Host: "custom.example.com" };
    const force = splitTransportHeaders(headers);
    expect(force).toEqual({ Host: "custom.example.com" });
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain("host");
  });

  it("drops content-length from the fetch set without forcing a value", () => {
    const headers = { "content-length": "999" };
    const force = splitTransportHeaders(headers);
    expect(force).toEqual({});
    expect(headers["content-length"]).toBeUndefined();
  });

  it("leaves connection in the fetch set (fetch carries it as-is)", () => {
    const headers = { Connection: "close" };
    expect(splitTransportHeaders(headers)).toEqual({});
    expect(headers.Connection).toBe("close");
  });

  it("ignores a blank host value and unrelated headers", () => {
    const headers = { Host: "  ", "X-Keep": "1" };
    expect(splitTransportHeaders(headers)).toEqual({});
    expect(headers["X-Keep"]).toBe("1");
    expect(headers.Host).toBeUndefined();
  });
});

describe("applyDispatchHeaders — final payload", () => {
  it("strips injected names then re-applies forced ones", async () => {
    const { applyDispatchHeadersForTest } = await import("open-sse/utils/proxyFetch.js");
    const out = applyDispatchHeadersForTest(
      { "sec-fetch-mode": "cors", host: "127.0.0.1", "X-Keep": "1" },
      ["sec-fetch-mode"],
      { Host: "custom.example.com" },
    );
    expect(out).toEqual({ "X-Keep": "1", Host: "custom.example.com" });
  });

  it("is a no-op object copy with neither strip, force, nor renames", async () => {
    const { applyDispatchHeadersForTest } = await import("open-sse/utils/proxyFetch.js");
    expect(applyDispatchHeadersForTest({ a: "1" }, [], null)).toEqual({ a: "1" });
  });

  it("renames a header fetch injects itself", async () => {
    const { applyDispatchHeadersForTest } = await import("open-sse/utils/proxyFetch.js");
    const out = applyDispatchHeadersForTest({ "user-agent": "undici" }, null, null, [{ name: "User-Agent", value: "X-Client" }]);
    expect(out).toEqual({ "X-Client": "undici" });
  });

  it("keeps a forced header after renames, so it cannot be renamed away", async () => {
    const { applyDispatchHeadersForTest } = await import("open-sse/utils/proxyFetch.js");
    const out = applyDispatchHeadersForTest(
      { host: "127.0.0.1" },
      null,
      { Host: "custom.example.com" },
      [{ name: "host", value: "X-Real-Host" }],
    );
    // The rename still applies to the original value; the user's Host override
    // is authoritative and is re-applied last.
    expect(out).toEqual({ "X-Real-Host": "127.0.0.1", Host: "custom.example.com" });
  });
});

describe("applyHeaderRenames — rename rules", () => {
  it("fixes the casing of a preset header", () => {
    const headers = { "user-agent": "x" };
    expect(applyHeaderRenames(headers, [{ name: "user-agent", value: "User-Agent" }])).toEqual({ "User-Agent": "x" });
  });

  it("renames to a different name", () => {
    const headers = { "user-agent": "x" };
    expect(applyHeaderRenames(headers, [{ name: "User-Agent", value: "X-Client" }])).toEqual({ "X-Client": "x" });
  });

  it("is a no-op when the source header is absent", () => {
    const headers = { "X-Keep": "1" };
    expect(applyHeaderRenames(headers, [{ name: "user-agent", value: "User-Agent" }])).toEqual({ "X-Keep": "1" });
  });

  it("replaces an existing target header instead of duplicating it", () => {
    const headers = { "user-agent": "from", "x-client": "old" };
    expect(applyHeaderRenames(headers, [{ name: "user-agent", value: "X-Client" }])).toEqual({ "X-Client": "from" });
  });

  it("accepts the map shape and skips blank rules", () => {
    expect(applyHeaderRenames({ a: "1" }, { A: "B", "": "C" })).toEqual({ B: "1" });
  });
});

describe("resolveTransportCasing — spellings undici cannot write", () => {
  it("returns nothing when every transport-owned name is lowercase", () => {
    expect(resolveTransportCasing({ host: "h", "content-length": "1" }, [])).toEqual({});
  });

  it("picks up the spelling of a listed custom header", () => {
    expect(resolveTransportCasing({ Host: "h", Connection: "keep-alive" }, [])).toEqual({
      host: "Host",
      connection: "Connection",
    });
  });

  it("takes a casing-fix rename rule and ignores a real rename", () => {
    expect(resolveTransportCasing({}, [{ name: "content-length", value: "Content-Length" }])).toEqual({
      "content-length": "Content-Length",
    });
    expect(resolveTransportCasing({}, [{ name: "host", value: "X-Real-Host" }])).toEqual({});
  });

  it("lets a rename rule override the listed spelling and clears a lowercase request", () => {
    expect(resolveTransportCasing({ Host: "h" }, [{ name: "host", value: "HOST" }])).toEqual({ host: "HOST" });
    expect(resolveTransportCasing({ Host: "h" }, [{ name: "host", value: "host" }])).toEqual({});
  });
});
