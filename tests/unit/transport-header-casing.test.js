import { describe, it, expect, beforeEach } from "vitest";
import http from "node:http";
import { DefaultExecutor } from "open-sse/executors/default.js";
import { resetNodeTransportForTests } from "open-sse/utils/nodeTransport.js";
import { __clearHeaderCache } from "open-sse/utils/headerCache.js";

// The wire is the only place this can be asserted: undici rewrites these three
// names in its HTTP/1 writer, so a unit test on the header object proves
// nothing about what the upstream actually receives.

let server;
let seen;
let port;

beforeEach(async () => {
  __clearHeaderCache();
  resetNodeTransportForTests();
  seen = [];
  server = http.createServer((req, res) => {
    seen.push(req.rawHeaders);
    req.resume();
    req.on("end", () => res.end("data: [DONE]\n\n"));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
});

async function send(providerSpecificData) {
  const ex = new DefaultExecutor("openai-compatible-chat-e2e");
  const result = await ex.execute({
    model: "m",
    body: { messages: [{ role: "user", content: "hi" }] },
    stream: true,
    credentials: {
      apiKey: "k",
      providerSpecificData: { baseUrl: `http://127.0.0.1:${port}/v1`, apiType: "chat", ...providerSpecificData },
    },
  });
  await result.response.text();
  const pairs = [];
  for (let i = 0; i < seen[0].length; i += 2) pairs.push([seen[0][i], seen[0][i + 1]]);
  return pairs;
}

function names(pairs) {
  return pairs.map(([name]) => name);
}

describe("wire spelling of host / connection / content-length", () => {
  it("keeps undici's lowercase default when nothing asks otherwise", async () => {
    const pairs = await send({});
    expect(names(pairs)).toContain("host");
    expect(names(pairs)).toContain("connection");
    expect(names(pairs)).toContain("content-length");
  });

  it("sends the capitalized spelling a rename rule asks for", async () => {
    const pairs = await send({
      renameHeaders: [
        { name: "connection", value: "Connection" },
        { name: "host", value: "Host" },
        { name: "content-length", value: "Content-Length" },
      ],
    });
    expect(names(pairs)).toContain("Host");
    expect(names(pairs)).toContain("Connection");
    expect(names(pairs)).toContain("Content-Length");
    expect(names(pairs)).not.toContain("host");
    expect(names(pairs)).not.toContain("content-length");
  });

  it("sends the spelling of a listed custom header", async () => {
    const pairs = await send({ customHeaders: [{ name: "Host", value: "custom.example.com" }] });
    expect(pairs).toContainEqual(["Host", "custom.example.com"]);
  });

  it("never sends a user content-length value, only its spelling", async () => {
    const pairs = await send({
      customHeaders: [{ name: "content-length", value: "999" }],
      renameHeaders: [{ name: "content-length", value: "Content-Length" }],
    });
    const entry = pairs.find(([name]) => name.toLowerCase() === "content-length");
    expect(entry[0]).toBe("Content-Length");
    expect(Number(entry[1])).not.toBe(999);
    expect(Number(entry[1])).toBeGreaterThan(0);
  });

  it("ignores a rename that moves a transport-owned name elsewhere", async () => {
    const pairs = await send({ renameHeaders: [{ name: "host", value: "X-Real-Host" }] });
    expect(names(pairs)).toContain("host");
    expect(names(pairs)).not.toContain("X-Real-Host");
  });

  it("still strips headers the user removed", async () => {
    const pairs = await send({ customHeaders: [{ name: "user-agent", value: "{remove}" }] });
    expect(names(pairs).map((n) => n.toLowerCase())).not.toContain("user-agent");
  });
});
