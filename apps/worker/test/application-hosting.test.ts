import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, request, type Server } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { test } from "node:test";
import { hostingHostname, isWorkloadHost, readHostingConfig } from "../../../packages/database/src/application-hosting.js";
import { createHostingGateway, responseHeaders } from "../src/hosting/gateway.js";
import { connectVerifiedPeer } from "../src/hosting/peer.js";
import { acceptedReadinessStatus, probePrivate } from "../src/hosting/probe.js";

const projectId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const deploymentId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const nonce = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const env = {
  WORKLOAD_DOMAIN: "pilot-example.com",
  WORKLOAD_EDGE_IPV4: "13.238.209.10",
  WORKLOAD_AUTO_PUBLISH_SINCE: "2026-12-05T08:00:00.000Z",
  WORKLOAD_APPROVED_PROJECTS: projectId + ":owner/repo:42",
};
const config = readHostingConfig(env)!;
const host = hostingHostname(config.domain, "demo", projectId);

test("allocates disjoint stable and immutable preview hostnames, including reserved or colliding slugs", () => {
  const stable = hostingHostname(config.domain, "API", projectId);
  assert.equal(stable, "p-app-bbbbbbbbbbbb4bbb8bbbbbbbbbbbbbbb." + config.domain);
  assert.notEqual(stable, hostingHostname(config.domain, "API", deploymentId));
  assert.notEqual(stable, hostingHostname(config.domain, "API", projectId, deploymentId));
  assert.ok(isWorkloadHost(hostingHostname(config.domain, "7".repeat(100), projectId, deploymentId), config.domain));
  for (const value of [
    "api." + config.domain, "nested." + host, host.toUpperCase(), host + ":443", host + ".",
    host + "\r\nX-Forwarded-Host: 169.254.169.254", host.replace(".", ";"),
  ]) assert.equal(isWorkloadHost(value, config.domain), false);
});

test("requires a separate registrable domain, a public pinned edge, and explicit owner approvals", () => {
  assert.equal(readHostingConfig({}), null);
  for (const values of [
    { WORKLOAD_DOMAIN: "apps.getcloudpilot.in" }, { WORKLOAD_DOMAIN: "co.uk" },
    { WORKLOAD_DOMAIN: "foo.example.co.uk", WORKLOAD_CONTROL_DOMAIN: "example.co.uk" },
    { WORKLOAD_DOMAIN: "getcloudpilot.in", WORKLOAD_CONTROL_DOMAIN: "elsewhere.net" },
    { WORKLOAD_EDGE_IPV4: "169.254.169.254" }, { WORKLOAD_EDGE_IPV4: "127.0.0.1" },
    { WORKLOAD_HEALTH_PATH: "//169.254.169.254/latest" }, { WORKLOAD_HEALTH_STATUS: "301" },
    { WORKLOAD_APPROVED_PROJECTS: projectId + ":owner/repo" },
  ]) assert.throws(() => readHostingConfig({ ...env, ...values }));
  assert.ok(acceptedReadinessStatus(config, 204));
  assert.equal(acceptedReadinessStatus(config, 302), false);
  assert.equal(acceptedReadinessStatus({ ...config, healthStatus: 204 }, 200), false);
});

async function listen(server: Server | ReturnType<typeof createTcpServer>) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

test("does not write bytes to a newly connected peer after its identity changes", async t => {
  let received = 0;
  const server = createTcpServer(socket => socket.on("data", chunk => { received += chunk.length; }));
  const port = await listen(server);
  t.after(() => server.close());
  await assert.rejects(connectVerifiedPeer({
    address: "127.0.0.1", port, startedAt: "a", endpointId: "changed",
  }, async () => false, AbortSignal.timeout(1_000)), /peer changed/u);
  assert.equal(received, 0);
});

test("probes guarded targets without following redirects or accepting an oversized body", async t => {
  let status = 301;
  const server = createServer((req, res) => {
    assert.equal(req.headers.host, host);
    res.writeHead(status, { Location: "http://169.254.169.254/" }).end("fixture");
  });
  const port = await listen(server);
  t.after(() => server.close());
  const peer = { address: "127.0.0.1", port, startedAt: "ts", endpointId: "fixture" };
  const signal = AbortSignal.timeout(2_000);
  assert.equal(await probePrivate(config, host, await connectVerifiedPeer(peer, async () => true, signal), signal), false);
  status = 200;
  assert.equal(await probePrivate(config, host, await connectVerifiedPeer(peer, async () => true, signal), signal), true);
});

test("forwards HTTP only to a known peer, filters credentials, and owns the probe marker", async t => {
  const runtime = createServer((req, res) => {
    assert.equal(req.headers.host, host);
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers["x-csrf-token"], undefined);
    assert.equal(req.headers["x-cloudpilot-probe"], undefined);
    res.writeHead(200, {
      "Set-Cookie": "cookie=unsafe", "X-Accel-Redirect": "/internal", "X-CloudPilot-Verified": "spoofed",
    });
    res.write("fixture-");
    res.end("app");
  });
  const upstream = await listen(runtime);
  t.after(() => runtime.close());
  let calls = 0;
  const gateway = createHostingGateway(config, async (hostname, token, signal) => {
    calls++;
    if (hostname !== host || (token && token !== nonce)) return null;
    return connectVerifiedPeer({ address: "127.0.0.1", port: upstream, startedAt: "ts", endpointId: "fixture" },
      async () => true, signal);
  });
  const port = await listen(gateway);
  t.after(() => gateway.close());
  const fetch = (hostname: string, path = "/", token?: string) => new Promise<{
    status: number | undefined; headers: import("node:http").IncomingHttpHeaders; body: string;
  }>((resolve, reject) => {
    const client = request({ host: "127.0.0.1", path, port, agent: false, headers: {
      host: hostname, Cookie: "control=secret", Authorization: "Bearer control-secret", "x-csrf-token": "secret",
      ...(token ? { "x-cloudpilot-probe": token } : {}),
    } }, response => {
      let body = "";
      response.on("data", chunk => { body += chunk; });
      response.once("end", () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    client.once("error", reject);
    client.end();
  });
  assert.equal((await fetch(host + ":443")).status, 421);
  assert.equal((await fetch(host, "//169.254.169.254")).status, 400);
  assert.equal(calls, 0);
  assert.equal((await fetch(hostingHostname(config.domain, "other", deploymentId))).status, 404);
  assert.equal((await fetch(host, "/", deploymentId)).status, 404);
  const response = await fetch(host, "/", nonce);
  assert.equal(response.status, 200);
  assert.equal(response.body, "fixture-app");
  assert.equal(response.headers["x-accel-redirect"], undefined);
  assert.equal(response.headers["set-cookie"], undefined);
  assert.equal(response.headers["x-cloudpilot-verified"], nonce);
  assert.equal((await fetch(host)).headers["x-cloudpilot-verified"], undefined);
  assert.deepEqual(responseHeaders({ connection: "upgrade, x-extra", "x-extra": "ignored", upgrade: "websocket" }), {});
});

test("streams the first chunk, upgrades WebSockets, and fails closed when the runtime is unavailable", async t => {
  let finishResponse: (() => void) | undefined;
  const runtime = createServer((_, response) => {
    response.writeHead(200, { "Content-Type": "text/plain" }).write("first");
    finishResponse = () => response.end("last");
  });
  runtime.on("upgrade", (req, socket) => {
    assert.equal(req.headers.host, host);
    assert.equal(req.headers.authorization, undefined);
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
      "Sec-WebSocket-Accept: " + accept + "\r\nSet-Cookie: unsafe=value\r\n\r\n");
  });
  const upstream = await listen(runtime);
  t.after(() => runtime.close());
  let available = true;
  const gateway = createHostingGateway(config, (_, _token, signal) => {
    if (!available) throw new Error("Disposable runtime unavailable");
    return connectVerifiedPeer({ address: "127.0.0.1", port: upstream, startedAt: "ts", endpointId: "fixture" },
      async () => true, signal);
  });
  const port = await listen(gateway);
  t.after(() => gateway.close());
  const options = { hostname: "127.0.0.1", port, path: "/", agent: false as const };
  const streamed = await new Promise<string>((resolve, reject) => {
    const client = request({ ...options, headers: { host } }, response => {
      let body = "";
      response.on("data", chunk => {
        body += chunk.toString();
        if (body === "first") finishResponse?.();
      });
      response.on("end", () => resolve(body));
      response.on("error", reject);
    });
    client.on("error", reject).setTimeout(3_000, () => client.destroy(new Error("Streaming timed out"))).end();
  });
  assert.equal(streamed, "firstlast");
  const upgraded = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    const client = request({ ...options, headers: {
      host, Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", authorization: "Bearer fixture",
    } });
    client.on("upgrade", (response, socket) => { socket.destroy(); resolve(response); });
    client.on("response", response => { response.resume(); reject(new Error("Expected WebSocket upgrade")); });
    client.on("error", reject).setTimeout(3_000, () => client.destroy(new Error("Upgrade timed out"))).end();
  });
  assert.equal(upgraded.statusCode, 101);
  assert.equal(upgraded.headers["sec-websocket-accept"], "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
  assert.equal(upgraded.headers["set-cookie"], undefined);

  available = false;
  const response = await new Promise<number | undefined>((resolve, reject) => {
    request({ ...options, headers: { host } }, res => {
      res.resume();
      resolve(res.statusCode);
    }).on("error", reject).end();
  });
  assert.equal(response, 502);
});

// ==================================================
// Multi-tenant hosting mode
// ==================================================

import {
  approvedHostingRuntime, hostingProjectEligible,
  type HostingRuntime,
} from "../../../packages/database/src/application-hosting.js";

const mtProjectId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const mtImageId = "sha256:" + "e".repeat(64);
const mtCommit = "f".repeat(40);

function fakeRuntime(overrides: {
  bindHost?: string | null;
  provider?: string;
  installationStatus?: string | null;
  repositoryFullName?: string | null;
  preparationName?: string | null;
  preparationStatus?: string;
  commitSha?: string | null;
  buildStatus?: string;
  imageId?: string | null;
  buildImageId?: string | null;
} = {}): HostingRuntime {
  const repositoryFullName = overrides.repositoryFullName === undefined ? "tenant/app" : overrides.repositoryFullName;
  return {
    projectId: mtProjectId,
    hostBindingAddress: overrides.bindHost === undefined ? "172.31.14.213" : overrides.bindHost,
    imageId: overrides.imageId === undefined ? mtImageId : overrides.imageId,
    build: {
      status: overrides.buildStatus ?? "SUCCEEDED",
      imageId: overrides.buildImageId === undefined ? mtImageId : overrides.buildImageId,
      resolvedCommitSha: mtCommit,
    },
    deployment: {
      status: "RUNNING",
      createdAt: new Date(),
      environment: "production",
      commitSha: overrides.commitSha === undefined ? mtCommit : overrides.commitSha,
      sourcePreparation: {
        repositoryFullName: overrides.preparationName === undefined ? repositoryFullName : overrides.preparationName,
        resolvedCommitSha: mtCommit,
        status: overrides.preparationStatus ?? "READY",
      },
      project: {
        slug: "app",
        repository: {
          provider: overrides.provider ?? "github",
          fullName: repositoryFullName,
          externalId: "4242",
          installation: overrides.installationStatus === null ? null : { status: overrides.installationStatus ?? "ACTIVE" },
        },
      },
    },
  } as unknown as HostingRuntime;
}

test("multi-tenant mode is explicit, default-disabled, and still validates approvals", () => {
  const base = { ...env, WORKLOAD_APPROVED_PROJECTS: "" };
  // Empty approvals are rejected without the operator flag.
  assert.throws(() => readHostingConfig(base));
  const enabled = readHostingConfig({ ...base, WORKLOAD_MULTI_TENANT_ENABLED: "true" })!;
  assert.equal(enabled.multiTenant, true);
  assert.equal(enabled.approvals.size, 0);
  // Any value other than "true" keeps owner-pilot semantics.
  const disabled = readHostingConfig({ ...env, WORKLOAD_MULTI_TENANT_ENABLED: "false" })!;
  assert.equal(disabled.multiTenant, false);
  assert.equal(disabled.approvals.size, 1);
  // Invalid approval entries still fail closed in multi-tenant mode.
  assert.throws(() => readHostingConfig({
    ...base, WORKLOAD_MULTI_TENANT_ENABLED: "true",
    WORKLOAD_APPROVED_PROJECTS: mtProjectId + ":bad entry",
  }));
});

test("multi-tenant runtime approval requires isolated execution, active GitHub installation and verified identity", () => {
  const mt = readHostingConfig({
    ...env, WORKLOAD_APPROVED_PROJECTS: "", WORKLOAD_MULTI_TENANT_ENABLED: "true",
  })!;
  const pilot = readHostingConfig(env)!;
  assert.equal(mt.multiTenant, true);

  // Happy path: private non-loopback bind host + ACTIVE installation + identity chain.
  assert.equal(approvedHostingRuntime(mt, fakeRuntime()), true);

  // Local Docker bind hosts never qualify for multi-tenant publishing.
  for (const bindHost of ["127.0.0.1", "::1", "0.0.0.0", "8.8.8.8", "169.254.169.254", null, ""]) {
    assert.equal(approvedHostingRuntime(mt, fakeRuntime({ bindHost })), false, String(bindHost));
  }

  // Authorization and identity failures all fail closed.
  for (const overrides of [
    { provider: "gitlab" },
    { installationStatus: "SUSPENDED" },
    { installationStatus: "REMOVED" },
    { installationStatus: null },
    { repositoryFullName: null },
    { preparationName: "other/repo" },
    { preparationStatus: "FAILED" },
    { commitSha: null },
    { buildStatus: "FAILED" },
    { imageId: "sha256:" + "0".repeat(64) },
    { buildImageId: "sha256:" + "0".repeat(64) },
  ]) {
    assert.equal(approvedHostingRuntime(mt, fakeRuntime(overrides)), false, JSON.stringify(overrides));
  }

  // Without the operator flag the same runtime is not approved.
  assert.equal(approvedHostingRuntime(pilot, fakeRuntime()), false);
  // And an empty-approval multi-tenant config cannot admit a
  // loopback-bound runtime even for a formerly approved id.
  assert.equal(approvedHostingRuntime(mt, fakeRuntime({ bindHost: "127.0.0.1" })), false);

  // Static owner-pilot approvals keep working unchanged in
  // both modes, including on loopback-bound runtimes, when
  // the approval entry is present in the config.
  const mtWithApproval = readHostingConfig({ ...env, WORKLOAD_MULTI_TENANT_ENABLED: "true" })!;
  const approvedRuntime = fakeRuntime({ bindHost: "127.0.0.1" });
  approvedRuntime.projectId = projectId;
  (approvedRuntime.deployment.project.repository as { fullName: string }).fullName = "owner/repo";
  (approvedRuntime.deployment.project.repository as { externalId: string }).externalId = "42";
  (approvedRuntime.deployment.sourcePreparation as { repositoryFullName: string }).repositoryFullName = "owner/repo";
  assert.equal(approvedHostingRuntime(pilot, approvedRuntime), true);
  assert.equal(approvedHostingRuntime(mtWithApproval, approvedRuntime), true);
});

test("hostingProjectEligible gates API status and publication consistently", () => {
  const mt = readHostingConfig({
    ...env, WORKLOAD_APPROVED_PROJECTS: "", WORKLOAD_MULTI_TENANT_ENABLED: "true",
  })!;
  const pilot = readHostingConfig(env)!;
  const project = (overrides: { provider?: string; installation?: string | null; approved?: boolean } = {}) => ({
    id: overrides.approved ? projectId : mtProjectId,
    repository: {
      provider: overrides.provider ?? "github",
      fullName: "tenant/app",
      installation: overrides.installation === null ? null : { status: overrides.installation ?? "ACTIVE" },
    },
  });
  assert.equal(hostingProjectEligible(mt, project()), true);
  assert.equal(hostingProjectEligible(mt, project({ installation: "SUSPENDED" })), false);
  assert.equal(hostingProjectEligible(mt, project({ installation: null })), false);
  assert.equal(hostingProjectEligible(mt, project({ provider: "gitlab" })), false);
  assert.equal(hostingProjectEligible(pilot, project()), false);
  assert.equal(hostingProjectEligible(pilot, project({ approved: true })), true);
});

test("public HTTPS routing uses dynamic policy on an isolated runtime without project approvals", () => {
  const config = readHostingConfig({ ...env, WORKLOAD_MULTI_TENANT_ENABLED: "true",
    WORKLOAD_APPROVED_PROJECTS: `${mtProjectId}:tenant/app:4242`, PUBLIC_GIT_TRUSTED_EXECUTION_ENABLED: "true",
  })!;
  const runtime = fakeRuntime({ installationStatus: null });
  const repo = runtime.deployment.project.repository!;
  repo.sourceType = "PUBLIC_GIT";
  repo.isArchived = false;
  const project = { id: runtime.projectId, repository: repo };
  assert.equal(hostingProjectEligible(config, project), true);
  assert.equal(approvedHostingRuntime(config, runtime), true);
  assert.equal(approvedHostingRuntime({ ...config, publicGitTrustedExecutionEnabled: false }, runtime), false);
  // Self-service public Git projects need no approval entry.
  assert.equal(approvedHostingRuntime({ ...config, approvals: new Map() }, runtime), true);
  assert.equal(approvedHostingRuntime(config, { ...runtime, hostBindingAddress: "127.0.0.1" }), false);
  assert.equal(approvedHostingRuntime(config, { ...runtime, hostBindingAddress: "10.99.99.999" }), false);
  // A mismatched legacy approval entry does not restrict the
  // dynamic policy in multi-tenant mode.
  repo.externalId = "4243";
  assert.equal(hostingProjectEligible(config, project), true);
  assert.equal(approvedHostingRuntime(config, runtime), true);
  // Archived repositories, installations and invalid ids fail closed.
  repo.isArchived = true;
  assert.equal(hostingProjectEligible(config, project), false);
  assert.equal(approvedHostingRuntime(config, runtime), false);
  repo.isArchived = false;
  repo.externalId = "not-an-id";
  assert.equal(hostingProjectEligible(config, project), false);
  assert.equal(approvedHostingRuntime(config, runtime), false);
  repo.externalId = "4243";
  repo.installation = { status: "ACTIVE" };
  assert.equal(hostingProjectEligible(config, project), false);
  assert.equal(approvedHostingRuntime(config, runtime), false);
  // Without multi-tenant mode and without a matching approval,
  // public Git projects remain ineligible.
  const singleTenant = readHostingConfig({ ...env,
    PUBLIC_GIT_TRUSTED_EXECUTION_ENABLED: "true" })!;
  assert.equal(singleTenant.multiTenant, false);
  assert.equal(hostingProjectEligible(singleTenant, project), false);
});
