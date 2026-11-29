import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import zlib from "node:zlib";
import { Readable, pipeline } from "node:stream";
import { tls13CipherList } from "./proxyFetch.js";
// undici's HTTP/1 writer hardcodes the spelling of exactly these three names
// (`host:`, `connection:`, `content-length:` in client-h1.js) and consumes their
// values before the header list, so a caller-supplied casing can never reach the
// wire through a fetch dispatcher. Node's own http/https writer sends the keys
// exactly as given — this transport exists only for requests whose user asked
// for a specific casing of one of those names.

const agents = new Map();
const tunnelAgents = new Map();

const DECODERS = {
  gzip: zlib.createGunzip,
  "x-gzip": zlib.createGunzip,
  deflate: zlib.createInflate,
  br: zlib.createBrotliDecompress,
  zstd: typeof zlib.createZstdDecompress === "function" ? zlib.createZstdDecompress : null,
};

function tlsAgentOptions(insecure, ecdhCurve, ciphers) {
  return {
    keepAlive: true,
    maxSockets: 64,
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: 250,
    ...(ecdhCurve ? { ecdhCurve } : {}),
    ...(ciphers ? { ciphers } : {}),
    ...(insecure ? { rejectUnauthorized: false } : {}),
  };
}

function directAgent(isTls, insecure, ecdhCurve, ciphers) {
  const key = `direct::${isTls ? "https" : "http"}::${insecure ? "insecure" : "secure"}::${ecdhCurve || ""}::${ciphers ? "tls13" : ""}`;
  let agent = agents.get(key);
  if (agent) return agent;
  agent = isTls
    ? new https.Agent(tlsAgentOptions(insecure, ecdhCurve, ciphers))
    : new http.Agent({ keepAlive: true, maxSockets: 64 });
  agents.set(key, agent);
  return agent;
}

function proxyAuthorization(proxy) {
  if (!proxy.username) return null;
  const user = decodeURIComponent(proxy.username);
  const pass = decodeURIComponent(proxy.password || "");
  return `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
}

// One CONNECT tunnel per socket. When the target is https the returned socket is
// already the TLS connection to it, so http.Agent can carry both schemes.
function connectThroughProxy(proxyUrl, targetUrl, { insecure, ecdhCurve, ciphers }) {
  const proxy = new URL(proxyUrl);
  const target = new URL(targetUrl);
  const proxyIsTls = proxy.protocol === "https:";
  const targetIsTls = target.protocol === "https:";
  const authority = `${target.hostname}:${target.port || (targetIsTls ? "443" : "80")}`;
  const auth = proxyAuthorization(proxy);

  return new Promise((resolve, reject) => {
    const mod = proxyIsTls ? https : http;
    const req = mod.request({
      host: proxy.hostname,
      port: proxy.port || (proxyIsTls ? 443 : 80),
      method: "CONNECT",
      path: authority,
      headers: { host: authority, ...(auth ? { "proxy-authorization": auth } : {}) },
      ...(proxyIsTls && insecure ? { rejectUnauthorized: false } : {}),
      ...(proxyIsTls && ecdhCurve ? { ecdhCurve } : {}),
      ...(proxyIsTls && ciphers ? { ciphers } : {}),
    });
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed with ${res.statusCode}`));
        return;
      }
      if (!targetIsTls) {
        resolve(socket);
        return;
      }
      const secureSocket = tls.connect(
        {
          socket,
          servername: target.hostname,
          ALPNProtocols: ["http/1.1"],
          ...(ecdhCurve ? { ecdhCurve } : {}),
          ...(ciphers ? { ciphers } : {}),
          ...(insecure ? { rejectUnauthorized: false } : {}),
        },
        () => resolve(secureSocket),
      );
      secureSocket.once("error", reject);
    });
    req.once("error", reject);
    req.end();
  });
}

// Agent over a proxy tunnel. The base must match the target scheme: Node's
// Agent validates `options.protocol` against it, so an http.Agent handed to
// https.request throws ERR_INVALID_PROTOCOL before any socket is made.

class HttpTunnelAgent extends http.Agent {
  constructor(connectFn, options) {
    super(options);
    this._connectFn = connectFn;
  }

  createConnection(options, callback) {
    this._connectFn(options).then((socket) => callback(null, socket), callback);
  }
}

class HttpsTunnelAgent extends https.Agent {
  constructor(connectFn, options) {
    super(options);
    this._connectFn = connectFn;
  }

  // connectThroughProxy already completed the TLS handshake to the target, so
  // hand its socket back as-is instead of letting the agent run TLS twice.
  createConnection(options, callback) {
    this._connectFn(options).then((socket) => callback(null, socket), callback);
  }
}

async function proxyAgent(proxyUrl, targetUrl, insecure, ecdhCurve, ciphers) {
  // A SOCKS agent resolves the target per connection, so one instance serves
  // every origin; a CONNECT tunnel is dialled for one fixed origin, so that
  // must be part of its key or a second provider would reuse the first host's
  // tunnel.
  const isSocks = /^socks/i.test(proxyUrl);
  const target = new URL(targetUrl);
  const secure = target.protocol === "https:";
  const key = isSocks
    ? `${proxyUrl}::socks`
    : `${proxyUrl}::${target.protocol}//${target.host}::${insecure ? "insecure" : "secure"}${ciphers ? "::tls13" : ""}`;
  const cached = tunnelAgents.get(key);
  if (cached) return cached;
  let agent;
  if (isSocks) {
    const { SocksProxyAgent } = await import("socks-proxy-agent");
    agent = new SocksProxyAgent(proxyUrl);
  } else {
    const Base = secure ? HttpsTunnelAgent : HttpTunnelAgent;
    agent = new Base(
      () => connectThroughProxy(proxyUrl, targetUrl, { insecure, ecdhCurve, ciphers }),
      { keepAlive: true, maxSockets: 64 },
    );
  }
  tunnelAgents.set(key, agent);
  return agent;
}

export function resetNodeTransportForTests() {
  for (const agent of agents.values()) agent.destroy();
  for (const agent of tunnelAgents.values()) agent.destroy?.();
  agents.clear();
  tunnelAgents.clear();
}

/**
 * Write the user-chosen spelling of the transport-owned names. `casing` maps a
 * lowercase name to the exact spelling to put on the wire; the value comes from
 * the request headers when the user supplied one, otherwise from what the
 * transport would have written anyway (URL host, keep-alive, byte length).
 * Content-Length always carries the real length of the body being sent.
 */
function buildRawHeaders(headers, casing, bodyBuffer, target) {
  const entries = Object.entries(headers || {});
  const valueOf = (lower) => entries.find(([k]) => k.toLowerCase() === lower)?.[1];
  const out = {};
  for (const [key, value] of entries) {
    if (Object.hasOwn(casing, key.toLowerCase())) continue;
    out[key] = value;
  }
  if (casing.host) out[casing.host] = valueOf("host") ?? target.host;
  if (casing.connection) out[casing.connection] = valueOf("connection") ?? "keep-alive";
  if (bodyBuffer) out[casing["content-length"] || "Content-Length"] = String(bodyBuffer.length);
  return out;
}

function toBufferBody(body) {
  if (body == null) return null;
  if (typeof body === "string") return Buffer.from(body);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  return undefined;
}

export function supportsRawTransport(body) {
  return toBufferBody(body) !== undefined;
}

// fetch inflates the body and drops the headers describing the encoding; the
// raw transport has to do the same or every caller sees compressed bytes.
function decodedBody(res) {
  const encoding = String(res.headers["content-encoding"] || "").trim().toLowerCase();
  const factory = DECODERS[encoding];
  if (!factory) return { stream: res, decoded: false };
  return { stream: pipeline(res, factory(), () => {}), decoded: true };
}

/**
 * One request through Node's http/https stack. Returns a fetch-shaped Response
 * so every caller of proxyAwareFetch keeps working unchanged.
 */
export async function nodeHttpRequest(
  url,
  options = {},
  { proxyUrl = null, insecure = false, ecdhCurve, tls13Ciphers = false, casing = {} } = {},
) {
  const target = new URL(url);
  const bodyBuffer = toBufferBody(options.body);
  if (bodyBuffer === undefined) throw new Error("raw transport requires a buffered body");
  const isTls = target.protocol === "https:";
  const ciphers = tls13Ciphers ? tls13CipherList() : undefined;
  const headers = buildRawHeaders(options.headers, casing, bodyBuffer, target);
  const agent = proxyUrl
    ? await proxyAgent(proxyUrl, url, insecure, ecdhCurve, ciphers)
    : directAgent(isTls, insecure, ecdhCurve, ciphers);
  const mod = isTls ? https : http;

  return await new Promise((resolve, reject) => {
    const req = mod.request(
      {
        hostname: target.hostname,
        port: target.port || (isTls ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: options.method || "GET",
        headers,
        agent,
        signal: options.signal,
        ...(isTls ? { servername: target.hostname } : {}),
      },
      (res) => {
        const responseHeaders = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          try { responseHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1]); } catch { /* invalid pair */ }
        }
        const { stream, decoded } = decodedBody(res);
        if (decoded) {
          responseHeaders.delete("content-encoding");
          responseHeaders.delete("content-length");
        }
        const bodyless = res.statusCode === 204 || res.statusCode === 304 || options.method === "HEAD";
        res.on("error", () => {});
        resolve(new Response(bodyless ? null : Readable.toWeb(stream), {
          status: res.statusCode,
          statusText: res.statusMessage || "",
          headers: responseHeaders,
        }));
      },
    );
    req.once("error", reject);
    req.end(bodyBuffer ?? undefined);
  });
}

export const __internals = { buildRawHeaders, decodedBody };
