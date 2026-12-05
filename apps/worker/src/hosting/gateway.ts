import { chmod, lstat, unlink } from "node:fs/promises";
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import { dirname } from "node:path";
import type { Duplex } from "node:stream";
import { hostingUuid, isWorkloadHost, type HostingConfig } from "@cloudpilot/database";
import { connectVerifiedPeer, inspectPeer, samePeer, type HostingExecutor } from "./peer.js";
import { resolveRoute } from "./store.js";

export const verificationHeader = "x-cloudpilot-probe";
export const verificationResponse = "x-cloudpilot-verified";
const gatewaySocket = "/run/cloudpilot-hosting/edge.sock";
const requestHeaders = new Set([
  "accept", "accept-encoding", "accept-language", "cache-control", "content-encoding",
  "content-length", "content-type", "if-match", "if-modified-since", "if-none-match",
  "if-range", "if-unmodified-since", "origin", "range", "user-agent",
  "sec-websocket-key", "sec-websocket-protocol", "sec-websocket-version", "sec-websocket-extensions",
]);
const blockedResponseHeaders = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te",
  "trailer", "transfer-encoding", "upgrade", "set-cookie", "set-cookie2", "clear-site-data", "alt-svc",
]);

export function applicationHeaders(headers: IncomingHttpHeaders, hostname: string, upgrade: boolean): IncomingHttpHeaders {
  const result: IncomingHttpHeaders = {
    host: hostname, "x-forwarded-host": hostname, "x-forwarded-proto": "https", "x-forwarded-port": "443",
  };
  for (const [name, value] of Object.entries(headers)) {
    if (requestHeaders.has(name) && value !== undefined) result[name] = value;
  }
  if (typeof headers["x-real-ip"] === "string") {
    result["x-real-ip"] = result["x-forwarded-for"] = headers["x-real-ip"];
  }
  if (upgrade) {
    result.upgrade = "websocket";
    result.connection = "Upgrade";
  }
  return result;
}

export function responseHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const nominated = new Set(headers.connection?.toLowerCase().split(",").map(name => name.trim()));
  return Object.fromEntries(Object.entries(headers).filter(([name]) =>
    !blockedResponseHeaders.has(name) && !nominated.has(name) &&
    !name.startsWith("x-accel-") && !name.startsWith("x-cloudpilot-")));
}

export function requestHost(req: IncomingMessage, domain: string) {
  const host = req.headers.host;
  return typeof host === "string" && isWorkloadHost(host, domain) &&
    req.headersDistinct.host?.length === 1 ? host : null;
}

export async function openHostingPeer(config: HostingConfig, executor: HostingExecutor, hostname: string,
  token: string | undefined, signal: AbortSignal) {
  const route = await resolveRoute(config, hostname, token);
  if (!route) return null;
  const peer = await inspectPeer(executor, route.runtime, signal);
  if (!peer || peer.startedAt !== route.dockerStartedAt ||
      peer.address !== route.upstreamAddress || peer.port !== route.upstreamPort ||
      peer.endpointId !== route.upstreamEndpointId) return null;
  return connectVerifiedPeer(peer, async () => {
    const now = await resolveRoute(config, hostname, token);
    return now?.id === route.id && now.revision === route.revision && now.runtimeInstanceId === route.runtimeInstanceId &&
      now.runtimeGeneration === route.runtimeGeneration && now.upstreamEndpointId === route.upstreamEndpointId &&
      now.dockerStartedAt === route.dockerStartedAt && now.upstreamAddress === route.upstreamAddress &&
      now.upstreamPort === route.upstreamPort &&
      samePeer(peer, await inspectPeer(executor, now.runtime, signal));
  }, signal);
}

export function createHostingGateway(config: HostingConfig,
  openPeer: (hostname: string, token: string | undefined, signal: AbortSignal) => Promise<Socket | null>) {
  let connections = 0;
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000, keepAliveTimeout: 3_000 });
  async function forward(req: IncomingMessage, output: ServerResponse | Duplex, head?: Buffer) {
    const websocket = head !== undefined;
    const finish = (status: number) => {
      if ("writeHead" in output) {
        if (!output.headersSent) output.writeHead(status, { "Cache-Control": "no-store" }).end();
        else output.destroy();
      } else output.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    const hostname = requestHost(req, config.domain);
    if (!hostname) return finish(421);
    if (!req.url || !/^\/(?!\/)/u.test(req.url) || /[\\\u0000-\u0020]/u.test(req.url) ||
        (websocket && (req.method !== "GET" || req.headers.upgrade?.toLowerCase() !== "websocket"))) return finish(400);
    const nonce = req.headers[verificationHeader];
    if (nonce !== undefined && (typeof nonce !== "string" || !hostingUuid.test(nonce) ||
        req.method !== "GET" || req.url !== config.healthPath || websocket)) return finish(404);
    if (connections >= 96) return finish(503);
    connections++;
    const clientGone = new AbortController();
    output.once("close", () => {
      connections--;
      clientGone.abort();
    });
    let socket: Socket | null;
    try {
      socket = await openPeer(hostname, nonce, AbortSignal.any([AbortSignal.timeout(5_000), clientGone.signal]));
    } catch {
      return finish(502);
    }
    if (!socket) return finish(404);
    if (clientGone.signal.aborted) { socket.destroy(); return; }

    const upstream = request({
      method: req.method, path: req.url, headers: applicationHeaders(req.headers, hostname, websocket),
      createConnection: () => socket, signal: clientGone.signal,
    });
    upstream.setTimeout(60_000, () => upstream.destroy());
    upstream.once("error", () => finish(502));
    upstream.once("response", response => {
      if (!("writeHead" in output)) { response.destroy(); finish(502); return; }
      const headers = responseHeaders(response.headers);
      headers["cache-control"] = "private, no-store";
      if (nonce) headers[verificationResponse] = nonce;
      response.once("error", () => output.destroy());
      response.once("aborted", () => output.destroy());
      output.writeHead(response.statusCode ?? 502, headers);
      response.pipe(output);
    });
    upstream.once("upgrade", (response, upgraded, remainder) => {
      if ("writeHead" in output || response.statusCode !== 101 ||
          response.headers.upgrade?.toLowerCase() !== "websocket" ||
          typeof response.headers["sec-websocket-accept"] !== "string") {
        upgraded.destroy();
        finish(502);
        return;
      }
      const safe = responseHeaders(response.headers);
      const headers = Object.entries(safe).flatMap(([name, value]) =>
        (Array.isArray(value) ? value : [value]).map(item => `${name}: ${item}\r\n`));
      output.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" + headers.join("") + "\r\n");
      if (remainder.length) output.write(remainder);
      if (head?.length) upgraded.write(head);
      upgraded.setTimeout(60_000, () => upgraded.destroy());
      upgraded.once("error", () => output.destroy());
      upgraded.once("close", () => output.destroy());
      output.once("error", () => upgraded.destroy());
      output.once("close", () => upgraded.destroy());
      output.pipe(upgraded).pipe(output);
    });
    if (websocket) upstream.end();
    else req.pipe(upstream);
  }
  server.on("request", (req, res) => { void forward(req, res).catch(() => res.destroy()); });
  server.on("upgrade", (req, socket, head) => { void forward(req, socket, head).catch(() => socket.destroy()); });
  return server;
}

export async function startHostingGateway(config: HostingConfig, executor: HostingExecutor) {
  const directory = await lstat(dirname(gatewaySocket));
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o7777) !== 0o2750) {
    throw new Error("Invalid hosting socket directory");
  }
  try {
    const stat = await lstat(gatewaySocket);
    if (!stat.isSocket() || stat.uid !== process.getuid?.()) throw new Error("Invalid hosting socket");
    const available = await new Promise<boolean>((resolve, reject) => {
      const socket = connect(gatewaySocket);
      socket.once("error", (error: NodeJS.ErrnoException) =>
        error.code === "ECONNREFUSED" ? resolve(false) : reject(error));
      socket.once("connect", () => { socket.destroy(); resolve(true); });
    });
    if (available) throw new Error("Hosting gateway is already running");
    await unlink(gatewaySocket);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const server = createHostingGateway(config, (host, token, signal) => openHostingPeer(config, executor, host, token, signal));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(gatewaySocket, () => resolve());
  });
  try {
    await chmod(gatewaySocket, 0o660);
    const socket = await lstat(gatewaySocket);
    if (!socket.isSocket() || socket.uid !== directory.uid || socket.gid !== directory.gid) {
      throw new Error("Invalid hosting socket ownership");
    }
  } catch (error) {
    server.close();
    throw error;
  }
  return server;
}
