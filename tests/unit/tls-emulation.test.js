// Per-connection TLS emulation (wreq-js) for compatible-provider nodes.
// The contracts pinned here are the ones that break user-visible behaviour:
// config normalization, and the executor handing the proxy to the adapter.
import { describe, it, expect, vi, afterEach } from "vitest";

const tlsHoisted = vi.hoisted(() => ({ calls: [] }));
const fetchHoisted = vi.hoisted(() => ({ calls: [] }));
const plainFetchHoisted = vi.hoisted(() => ({ calls: [] }));

describe("tlsEmulationClient config handling", () => {
  it("normalizes presets and drops unknown ones", async () => {
    const { normalizeTlsEmulation, resolveEmulationConfig } = await import(
      "../../open-sse/services/tlsEmulationClient.js"
    );

    expect(normalizeTlsEmulation({ preset: "grok" })).toEqual({ preset: "grok" });
    expect(normalizeTlsEmulation({ preset: "nope" })).toBeNull();
    expect(normalizeTlsEmulation(null)).toBeNull();
    expect(normalizeTlsEmulation({ browser: "  ", os: "", cipherList: "" })).toBeNull();

    expect(resolveEmulationConfig({ preset: "grok" })).toEqual({ browser: "chrome_146", os: "macos" });
    expect(resolveEmulationConfig({ preset: "nope" })).toBeNull();
    expect(resolveEmulationConfig({ browser: "chrome_146", os: "macos" }))
      .toEqual({ browser: "chrome_146", os: "macos" });
    expect(resolveEmulationConfig({ cipherList: "TLS_AES_128_GCM_SHA256" }))
      .toEqual({ cipherList: "TLS_AES_128_GCM_SHA256" });
  });

  it("strips header-injectable characters and rejects malformed cipher lists", async () => {
    const { normalizeTlsEmulation } = await import("../../open-sse/services/tlsEmulationClient.js");

    expect(normalizeTlsEmulation({ browser: "chrome_146\r\nX-Evil: 1" })).toBeNull();
    expect(normalizeTlsEmulation({ cipherList: "A:B\r\nInjected: yes" })).toBeNull();
    expect(normalizeTlsEmulation({ browser: "chrome_146", os: "macos", cipherList: "A:B" }))
      .toEqual({ browser: "chrome_146", os: "macos", cipherList: "A:B" });
  });

  it("keeps browser default headers off unless explicitly requested", async () => {
    const { resolveEmulationConfig, normalizeTlsEmulation } = await import(
      "../../open-sse/services/tlsEmulationClient.js"
    );

    // Parity is the default: only the handshake changes.
    expect(resolveEmulationConfig({ preset: "grok" })).toEqual({ browser: "chrome_146", os: "macos" });
    expect(resolveEmulationConfig({ preset: "grok", includeBrowserHeaders: true }))
      .toEqual({ browser: "chrome_146", os: "macos", includeBrowserHeaders: true });
    // The toggle survives normalization and is dropped when false.
    expect(normalizeTlsEmulation({ preset: "grok", includeBrowserHeaders: true }))
      .toEqual({ preset: "grok", includeBrowserHeaders: true });
    expect(normalizeTlsEmulation({ preset: "grok", includeBrowserHeaders: false }))
      .toEqual({ preset: "grok" });
  });

  it("resolves a raw-handshake preset without layering ALPN extras", async () => {
    const { resolveEmulationConfig, normalizeTlsEmulation } = await import(
      "../../open-sse/services/tlsEmulationClient.js"
    );

    const omp = resolveEmulationConfig({ preset: "ohmpi" });
    expect(omp.browser).toBeUndefined();
    expect(omp.os).toBeUndefined();
    expect(omp.tls.alpnProtocols).toEqual(["HTTP1"]);
    expect(omp.tls.cipherList).toContain("ECDHE-RSA-AES128-GCM-SHA256");
    // BoringSSL handshake shape: 17 suites, MLKEM first, PSK mode on.
    expect(omp.tls.cipherList.split(":")).toHaveLength(17);
    expect(omp.tls.curvesList.split(":")[0]).toBe("X25519MLKEM768");
    expect(omp.tls.preSharedKey).toBe(true);
    // The http2 flag must not override a handshake that pins its own ALPN.
    expect(resolveEmulationConfig({ preset: "ohmpi", http2: true }).tls.alpnProtocols)
      .toEqual(["HTTP1"]);
    expect(normalizeTlsEmulation({ preset: "ohmpi" })).toEqual({ preset: "ohmpi" });
  });
});

describe("BaseExecutor threads tlsEmulation into the transport", () => {
  afterEach(() => {
    vi.doUnmock("../../open-sse/services/tlsEmulationClient.js");
    vi.doUnmock("../../open-sse/utils/proxyFetch.js");
    vi.resetModules();
  });

  it("routes a compatible-node request through wreq-js", async () => {
    tlsHoisted.calls.length = 0;
    fetchHoisted.calls.length = 0;

    vi.doMock("../../open-sse/services/tlsEmulationClient.js", async (importOriginal) => {
      const actual = await importOriginal();
      return {
        ...actual,
        tlsEmulationFetch: (url, init, options) => {
          tlsHoisted.calls.push({ url, init, options });
          return Promise.resolve(new Response("{}", { status: 200 }));
        },
      };
    });
    vi.doMock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => {
      const actual = await importOriginal();
      return {
        ...actual,
        proxyAwareFetch: async (url, options, proxyOptions) => {
          fetchHoisted.calls.push({ url, options, proxyOptions });
          // Simulate proxyAwareFetch's adapter delegation for both paths.
          if (options.directFetch) {
            return options.directFetch(url, options, "");
          }
          return new Response("{}", { status: 200 });
        },
      };
    });

    const { BaseExecutor } = await import("../../open-sse/executors/base.js");
    const exec = new BaseExecutor("openai-compatible-chat-x", {
      baseUrl: "https://upstream.test/v1/chat/completions",
    });

    await exec.execute({
      model: "test-model",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: {
        apiKey: "sk-test",
        providerSpecificData: { tlsEmulation: { preset: "grok" } },
      },
    });

    expect(fetchHoisted.calls.length).toBeGreaterThan(0);
    expect(fetchHoisted.calls[0].options.directFetch?.proxyCapable).toBe(true);
    expect(tlsHoisted.calls.length).toBeGreaterThan(0);
    expect(tlsHoisted.calls[0].options.emulation).toEqual({ browser: "chrome_146", os: "macos" });
    // Credentials never become part of the emulation config.
    expect(JSON.stringify(tlsHoisted.calls[0].options)).not.toContain("sk-test");
  });

  it("leaves native fetch alone when no emulation is configured", async () => {
    plainFetchHoisted.calls.length = 0;
    vi.doMock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => {
      const actual = await importOriginal();
      return {
        ...actual,
        proxyAwareFetch: async (url, options, proxyOptions) => {
          plainFetchHoisted.calls.push({ url, options, proxyOptions });
          return new Response("{}", { status: 200 });
        },
      };
    });

    const { BaseExecutor } = await import("../../open-sse/executors/base.js");
    const exec = new BaseExecutor("openai-compatible-chat-y", { baseUrl: "https://upstream.test/v1/chat/completions" });

    await exec.execute({
      model: "test-model",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: { apiKey: "sk-test", providerSpecificData: {} },
    });

    expect(plainFetchHoisted.calls[0].options.directFetch).toBeUndefined();
  });
});
