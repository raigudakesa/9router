import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { DefaultExecutor } from "open-sse/executors/default.js";
import { resetNodeTransportForTests, nodeHttpRequest } from "open-sse/utils/nodeTransport.js";
import { __clearHeaderCache } from "open-sse/utils/headerCache.js";
import { LOCALHOST_KEY, LOCALHOST_CERT } from "../fixtures/localhostTls.js";

// Regression: the tunnel agent used to extend `http.Agent` for every target, so
// `https.request` threw ERR_INVALID_PROTOCOL before opening a socket. The caller
// caught it and silently retried direct — the proxy was skipped and the real IP
// leaked, which also made a proxy-gated upstream refuse the request.

let target;
let proxy;
let seen;
let tunnels;
let targetPort;
let proxyPort;
let targetIsTls = false;

function handler(req, res) {
  seen.push(req.rawHeaders);
  req.resume();
  req.on("end", () => res.end("data: [DONE]\n\n"));
}

async function startTarget(isTls) {
  targetIsTls = isTls;
  target = isTls
    ? https.createServer({ key: LOCALHOST_KEY, cert: LOCALHOST_CERT }, handler)
    : http.createServer(handler);
  await new Promise((resolve) => target.listen(0, "127.0.0.1", resolve));
  targetPort = target.address().port;
}

async function startProxy() {
  tunnels = [];
  proxy = http.createServer((req, res) => res.end("proxy"));
  proxy.on("connect", (req, clientSocket, head) => {
    tunnels.push(req.url);
    const [host, port] = req.url.split(":");
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  proxyPort = proxy.address().port;
}

beforeEach(() => {
  __clearHeaderCache();
  resetNodeTransportForTests();
  seen = [];
  targetIsTls = false;
});

afterEach(() => {
  target?.close();
  proxy?.close();
  target = undefined;
  proxy = undefined;
});

const casingOnly = { renameHeaders: [{ name: "host", value: "Host" }] };

async function sendViaProxy(proxyOptions, providerSpecificData = casingOnly) {
  const scheme = targetIsTls ? "https" : "http";
  const ex = new DefaultExecutor("openai-compatible-chat-e2e");
  const result = await ex.execute({
    model: "m",
    body: { messages: [{ role: "user", content: "hi" }] },
    stream: true,
    credentials: {
      apiKey: "k",
      providerSpecificData: {
        baseUrl: `${scheme}://127.0.0.1:${targetPort}/v1`,
        apiType: "chat",
        ...providerSpecificData,
      },
    },
    proxyOptions,
  });
  await result.response.text();
  return result;
}

const strictProxy = () => ({
  enabled: true,
  connectionProxyEnabled: true,
  connectionProxyUrl: `http://127.0.0.1:${proxyPort}`,
  strictProxy: true,
});

function seenEntries() {
  const entries = [];
  for (let i = 0; i < seen[0].length; i += 2) entries.push([seen[0][i], seen[0][i + 1]]);
  return entries;
}

describe("raw transport through a proxy", () => {
  it("opens the tunnel instead of skipping it", async () => {
    await startTarget(false);
    await startProxy();
    await sendViaProxy(strictProxy());
    expect(tunnels.length).toBeGreaterThan(0);
    expect(tunnels[0]).toContain(String(targetPort));
  });

  it("tunnels an https target, which is the case that used to throw", async () => {
    await startTarget(true);
    await startProxy();
    await sendViaProxy(strictProxy());
    expect(tunnels.length).toBeGreaterThan(0);
    expect(tunnels[0]).toContain(String(targetPort));
  });

  it("still delivers the custom headers and the requested spelling", async () => {
    await startTarget(false);
    await startProxy();
    await sendViaProxy(strictProxy(), {
      customHeaders: [
        { name: "X-Custom-A", value: "one" },
        { name: "sec-fetch-mode", value: "{remove}" },
      ],
      renameHeaders: [{ name: "host", value: "Host" }],
    });
    const entries = seenEntries();
    const byName = Object.fromEntries(entries);
    expect(byName["X-Custom-A"]).toBe("one");
    expect(byName.Host).toBeDefined();
    expect(entries.map(([n]) => n.toLowerCase())).not.toContain("sec-fetch-mode");
  });

  it("keys the tunnel cache by origin, so a second host is not dialled through the first", async () => {
    await startTarget(false);
    await startProxy();
    const text = await (await nodeHttpRequest(`http://127.0.0.1:${targetPort}/a`, { method: "POST", body: "{}" }, {
      proxyUrl: `http://127.0.0.1:${proxyPort}`,
      casing: { host: "Host" },
    })).text();
    expect(text).toContain("[DONE]");

    const other = http.createServer((req, res) => { res.writeHead(200); res.end("ok"); });
    await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve));
    const otherPort = other.address().port;
    await (await nodeHttpRequest(`http://127.0.0.1:${otherPort}/b`, { method: "POST", body: "{}" }, {
      proxyUrl: `http://127.0.0.1:${proxyPort}`,
      casing: { host: "Host" },
    })).text();
    other.close();

    expect(tunnels).toContain(`127.0.0.1:${targetPort}`);
    expect(tunnels).toContain(`127.0.0.1:${otherPort}`);
  });
});
