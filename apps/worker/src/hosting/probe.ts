import { Resolver } from "node:dns/promises";
import { request, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import { isWorkloadHost, type HostingConfig } from "@cloudpilot/database";
import { verificationHeader, verificationResponse } from "./gateway.js";

export function acceptedReadinessStatus(config: HostingConfig, status: number) {
  return config.healthStatus === null ? status >= 200 && status < 300 : status === config.healthStatus;
}

function readProbe(response: IncomingMessage, config: HostingConfig, token: string | undefined,
  finish: (value: boolean) => void) {
  if (!acceptedReadinessStatus(config, response.statusCode ?? 0) ||
      (token && response.headers[verificationResponse] !== token)) {
    finish(false);
    response.destroy();
    return;
  }
  let bytes = 0;
  response.on("data", chunk => {
    bytes += chunk.length;
    if (bytes > 256 * 1024) { finish(false); response.destroy(); }
  });
  response.once("end", () => finish(response.complete));
  response.once("close", () => finish(false));
  response.once("error", () => finish(false));
}

export function probePrivate(config: HostingConfig, hostname: string, socket: Socket, signal: AbortSignal) {
  return new Promise<boolean>(resolve => {
    const req = request({
      path: config.healthPath, method: "GET", headers: { host: hostname, connection: "close" },
      createConnection: () => socket, signal,
    }, response => readProbe(response, config, undefined, resolve));
    req.once("upgrade", (_, connection) => { connection.destroy(); resolve(false); });
    req.once("error", () => resolve(false));
    req.end();
  });
}

export async function probeHttps(config: HostingConfig, hostname: string, token: string, signal: AbortSignal) {
  if (!isWorkloadHost(hostname, config.domain) || signal.aborted) return false;
  const resolver = new Resolver({ timeout: 1500, tries: 2 });
  const abort = () => resolver.cancel();
  signal.addEventListener("abort", abort, { once: true });
  try {
    const [addresses, ipv6] = await Promise.all([
      resolver.resolve4(hostname),
      resolver.resolve6(hostname).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENODATA" || error.code === "ENOTFOUND") return [];
        throw error;
      }),
    ]);
    if (!addresses.length || addresses.some(address => address !== config.edgeIp) || ipv6.length || signal.aborted) return false;
    return await new Promise<boolean>(resolve => {
      // DNS is checked separately. Pin the connection to the approved edge while retaining public SNI and certificate validation.
      const req = httpsRequest({
        hostname: config.edgeIp, servername: hostname, port: 443, agent: false,
        minVersion: "TLSv1.2", rejectUnauthorized: true, method: "GET", path: config.healthPath, signal,
        headers: { host: hostname, [verificationHeader]: token, connection: "close" },
      }, response => readProbe(response, config, token, resolve));
      req.once("upgrade", (_, socket) => { socket.destroy(); resolve(false); });
      req.once("error", () => resolve(false));
      req.end();
    });
  } catch {
    return false;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
