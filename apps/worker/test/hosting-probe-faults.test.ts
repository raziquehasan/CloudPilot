import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import test from "node:test";
import type { HostingConfig } from "@cloudpilot/database";
import { acceptedReadinessStatus, probeHttps, probePrivate, type HttpsProbeDeps } from "../src/hosting/probe.js";
import { verificationHeader, verificationResponse } from "../src/hosting/gateway.js";

// Dedicated DNS/TLS/probe-level fault injection for public hosting
// verification (Phase 4 §5). DNS answers and the HTTPS request are
// injected so every failure mode is deterministic; no real public DNS,
// certificate or edge endpoint is contacted. probePrivate cases use a
// real loopback TCP socket against a disposable local HTTP server.

const config: HostingConfig = {
  domain: "pilot-example.com",
  edgeIp: "13.238.209.10",
  autoPublishSince: new Date("2026-01-01T00:00:00Z"),
  healthPath: "/healthz",
  healthStatus: null,
  approvals: new Map(),
  multiTenant: false,
};
const hostname = `d-myapp-${"a".repeat(32)}.pilot-example.com`;
const token = "7d2f1c9e-4b3a-4e5f-8a6b-1c2d3e4f5a6b";

const goodDns: HttpsProbeDeps = {
  resolve4: async () => [config.edgeIp],
  resolve6: async () => [],
};

class FakeRequest extends EventEmitter {
  ended = false;
  constructor(private readonly respond: (req: FakeRequest) => void) { super(); }
  end() {
    this.ended = true;
    queueMicrotask(() => this.respond(this));
  }
}

function fakeHttps(handler: {
  status?: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
  fail?: Error;
  neverRespond?: boolean;
  upgrade?: boolean;
}): { deps: HttpsProbeDeps; requests: FakeRequest[] } {
  const requests: FakeRequest[] = [];
  const deps: HttpsProbeDeps = {
    ...goodDns,
    request: ((options: unknown, callback?: (res: unknown) => void) => {
      const req = new FakeRequest(() => {
        if (handler.fail) { req.emit("error", handler.fail); return; }
        if (handler.neverRespond) return;
        if (handler.upgrade) {
          const socket = new EventEmitter() as Socket;
          (socket as unknown as { destroy: () => void }).destroy = () => {};
          req.emit("upgrade", { statusCode: 101 }, socket, Buffer.alloc(0));
          return;
        }
        const body = handler.body ?? "ok";
        const response = Object.assign(new EventEmitter(), {
          statusCode: handler.status ?? 200,
          headers: handler.headers ?? {},
          complete: true,
          destroy: () => {},
        }) as unknown as IncomingMessage;
        queueMicrotask(() => {
          callback?.(response);
          if (typeof body === "string" || Buffer.isBuffer(body)) {
            response.emit("data", Buffer.from(body));
          }
          response.emit("end");
        });
      });
      requests.push(req);
      return req as never;
    }) as never,
  };
  return { deps, requests };
}

const verifiedHeaders = { [verificationResponse]: token };

test("probe rejects hostnames outside the workload domain without any DNS or TLS work", async () => {
  let dnsCalls = 0;
  const deps: HttpsProbeDeps = {
    resolve4: async () => { dnsCalls++; return [config.edgeIp]; },
    resolve6: async () => [],
  };
  assert.equal(await probeHttps(config, "evil.example.com", token, new AbortController().signal, deps), false);
  assert.equal(await probeHttps(config, `d-x-${"b".repeat(32)}.other.com`, token, new AbortController().signal, deps), false);
  assert.equal(dnsCalls, 0);
});

test("DNS resolution failure (NXDOMAIN/SERVFAIL) fails verification", async () => {
  for (const code of ["ENOTFOUND", "SERVFAIL", "ETIMEOUT"]) {
    const deps: HttpsProbeDeps = {
      resolve4: async () => { throw Object.assign(new Error("dns"), { code }); },
      resolve6: async () => [],
    };
    assert.equal(await probeHttps(config, hostname, token, new AbortController().signal, deps), false, code);
  }
});

test("incorrect DNS target (A record not equal to the approved edge IP) fails verification", async () => {
  const { deps, requests } = fakeHttps({ headers: verifiedHeaders });
  deps.resolve4 = async () => ["192.0.2.10"];
  assert.equal(await probeHttps(config, hostname, token, new AbortController().signal, deps), false);
  assert.equal(requests.length, 0, "TLS must not be attempted against an unapproved target");
});

test("DNS propagation delay (no addresses yet) fails verification", async () => {
  const deps: HttpsProbeDeps = { ...goodDns, resolve4: async () => [] };
  assert.equal(await probeHttps(config, hostname, token, new AbortController().signal, deps), false);
});

test("unexpected AAAA record fails verification", async () => {
  const deps: HttpsProbeDeps = { ...goodDns, resolve6: async () => ["2606:4700:4700::1111"] };
  assert.equal(await probeHttps(config, hostname, token, new AbortController().signal, deps), false);
});

test("mixed correct and incorrect A records fail verification", async () => {
  const deps: HttpsProbeDeps = { ...goodDns, resolve4: async () => [config.edgeIp, "198.51.100.7"] };
  assert.equal(await probeHttps(config, hostname, token, new AbortController().signal, deps), false);
});

test("TLS certificate mismatch, expiry and invalid chain all surface as request errors", async () => {
  for (const code of ["DEPTH_ZERO_SELF_SIGNED_CERT", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ERR_TLS_CERT_ALTNAME_INVALID"]) {
    const { deps } = fakeHttps({ fail: Object.assign(new Error("tls"), { code }) });
    assert.equal(await probeHttps(config, hostname, token, new AbortController().signal, deps), false, code);
  }
});

test("HTTPS verification timeout (abort while request in flight) fails verification", async () => {
  const controller = new AbortController();
  const { deps } = fakeHttps({ neverRespond: true });
  const pending = probeHttps(config, hostname, token, controller.signal, deps);
  controller.abort();
  assert.equal(await pending, false);
});

test("pre-aborted signal fails verification before any DNS work", async () => {
  let dnsCalls = 0;
  const deps: HttpsProbeDeps = {
    resolve4: async () => { dnsCalls++; return [config.edgeIp]; },
    resolve6: async () => [],
  };
  const controller = new AbortController();
  controller.abort();
  assert.equal(await probeHttps(config, hostname, token, controller.signal, deps), false);
  assert.equal(dnsCalls, 0);
});

test("HTTPS non-2xx status fails verification", async () => {
  for (const status of [404, 500, 503]) {
    const { deps } = fakeHttps({ status, headers: verifiedHeaders });
    assert.equal(await probeHttps(config, hostname, token, new AbortController().signal, deps), false, String(status));
  }
});

test("configured healthStatus requires an exact match", async () => {
  const strict: HostingConfig = { ...config, healthStatus: 204 };
  const wrong = fakeHttps({ status: 200, headers: verifiedHeaders });
  assert.equal(await probeHttps(strict, hostname, token, new AbortController().signal, wrong.deps), false);
  const right = fakeHttps({ status: 204, headers: verifiedHeaders, body: "" });
  assert.equal(await probeHttps(strict, hostname, token, new AbortController().signal, right.deps), true);
});

test("missing or mismatched verification response header fails verification", async () => {
  for (const headers of [{}, { [verificationResponse]: "wrong-token" }, { [verificationResponse]: token.toUpperCase() }]) {
    const { deps } = fakeHttps({ headers });
    assert.equal(await probeHttps(config, hostname, token, new AbortController().signal, deps), false, JSON.stringify(headers));
  }
});

test("successful HTTPS verification requires status, token header and complete bounded body", async () => {
  const { deps, requests } = fakeHttps({ headers: verifiedHeaders, body: "healthy" });
  assert.equal(await probeHttps(config, hostname, token, new AbortController().signal, deps), true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.ended, true);
});

test("oversized probe response body fails verification", async () => {
  const { deps } = fakeHttps({ headers: verifiedHeaders, body: Buffer.alloc(256 * 1024 + 1, 120) });
  assert.equal(await probeHttps(config, hostname, token, new AbortController().signal, deps), false);
});

test("response close before completion and upgrade attempts fail verification", async () => {
  const closed = fakeHttps({ headers: verifiedHeaders });
  // Simulate premature close: response emits close without end.
  const deps: HttpsProbeDeps = {
    ...goodDns,
    request: ((options: unknown, callback?: (res: unknown) => void) => {
      const req = new FakeRequest(() => {
        const response = Object.assign(new EventEmitter(), {
          statusCode: 200, headers: verifiedHeaders, complete: false, destroy: () => {},
        }) as unknown as IncomingMessage;
        queueMicrotask(() => { callback?.(response); response.emit("close"); });
      });
      return req as never;
    }) as never,
  };
  assert.equal(await probeHttps(config, hostname, token, new AbortController().signal, deps), false);
  void closed;

  const upgrade = fakeHttps({ headers: verifiedHeaders, upgrade: true });
  assert.equal(await probeHttps(config, hostname, token, new AbortController().signal, upgrade.deps), false);
});

test("acceptedReadinessStatus honors the configured health policy", () => {
  assert.equal(acceptedReadinessStatus(config, 200), true);
  assert.equal(acceptedReadinessStatus(config, 204), true);
  assert.equal(acceptedReadinessStatus(config, 301), false);
  assert.equal(acceptedReadinessStatus({ ...config, healthStatus: 204 }, 200), false);
  assert.equal(acceptedReadinessStatus({ ...config, healthStatus: 204 }, 204), true);
});

async function withApp(handler: (req: IncomingMessage, res: ServerResponse) => void,
  run: (port: number) => Promise<void>) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    await run(address.port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function probeSocket(port: number, configOverride?: Partial<HostingConfig>) {
  const socket = connect(port, "127.0.0.1");
  await once(socket, "connect");
  return probePrivate({ ...config, ...configOverride }, hostname, socket as Socket,
    new AbortController().signal);
}

test("private readiness probe fails on application 5xx and accepts 2xx", async () => {
  await withApp((_req, res) => { res.writeHead(500).end("bad"); }, async (port) => {
    assert.equal(await probeSocket(port), false, "readiness failure");
  });
  await withApp((_req, res) => { res.writeHead(200).end("ok"); }, async (port) => {
    assert.equal(await probeSocket(port), true);
  });
});

test("private readiness probe enforces configured healthStatus exactly", async () => {
  await withApp((_req, res) => { res.writeHead(200).end("ok"); }, async (port) => {
    assert.equal(await probeSocket(port, { healthStatus: 204 }), false);
  });
  await withApp((_req, res) => { res.writeHead(204).end(); }, async (port) => {
    assert.equal(await probeSocket(port, { healthStatus: 204 }), true);
  });
});

test("private readiness probe fails on oversized body and dead sockets", async () => {
  await withApp((_req, res) => { res.writeHead(200).end(Buffer.alloc(256 * 1024 + 1, 120)); }, async (port) => {
    assert.equal(await probeSocket(port), false);
  });
  const dead = connect(1, "127.0.0.1");
  dead.on("error", () => {});
  await new Promise<void>((resolve) => dead.once("close", () => resolve()).once("error", () => resolve()));
  assert.equal(await probePrivate(config, hostname, dead as Socket, new AbortController().signal), false);
});
