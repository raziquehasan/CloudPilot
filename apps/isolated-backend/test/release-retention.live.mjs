import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "../dist/server.js";
import { loadEnv } from "../dist/env.js";

// Run on a disposable Docker engine after building this workspace.
if (process.env.CLOUDPILOT_DISPOSABLE_DOCKER !== "yes") {
  throw new Error("CLOUDPILOT_DISPOSABLE_DOCKER=yes is required");
}
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 45_000 }).trim();
assert.equal(docker("ps", "--filter", "label=cloudpilot.managed=true", "--format", "{{.ID}}"), "");
const image = process.env.CLOUDPILOT_FIXTURE_IMAGE ?? "node:22-alpine";
const imageId = docker("image", "inspect", "--format", "{{.Id}}", image);
const workspaceId = randomUUID();
const projectId = randomUUID();
const deploymentId = randomUUID();
const runtimeId = randomUUID();
const backendId = `retention-test-${runtimeId}`;
const network = `cloudpilot-net-${projectId}`;
const workload = `runtime-${runtimeId}`;
const observerToken = randomBytes(32).toString("hex");
const state = mkdtempSync(join(tmpdir(), "cloudpilot-runtime-retention-"));
const cleanups = [() => rmSync(state, { recursive: true, force: true })];
const labelArgs = (labels) => Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]);
const ownership = {
  "cloudpilot.managed": "true", "cloudpilot.backend": backendId,
  "cloudpilot.workspaceId": workspaceId, "cloudpilot.projectId": projectId,
};

try {
  const networkId = docker("network", "create", ...labelArgs(ownership), network);
  cleanups.push(() => docker("network", "rm", network));
  const address = process.env.CLOUDPILOT_FIXTURE_BIND_ADDRESS ??
    docker("run", "--rm", "--pull", "never", "--network", "host", imageId,
      "ip", "-4", "route", "get", "198.51.100.1").match(/\bsrc (\S+)/)?.[1];
  assert.match(address ?? "", /^(?:10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.)/);
  const workloadLabels = labelArgs({
    ...ownership, "cloudpilot.deploymentId": deploymentId, "cloudpilot.runtimeInstanceId": runtimeId,
    "cloudpilot.attempt": "1", "cloudpilot.image-id": imageId,
  });
  const containerId = docker("create", "--pull", "never", "--name", workload, "--network", network,
    "--publish", `${address}:${randomInt(40000, 60000)}:3000`, ...workloadLabels, imageId,
    "node", "-e", "require('http').createServer((_, res) => res.end('cloudpilot-retained')).listen(3000)");
  cleanups.push(() => docker("rm", "-f", workload));
  docker("start", workload);
  const ports = JSON.parse(docker("inspect", "--format", "{{json .NetworkSettings.Ports}}", containerId));
  const [binding] = ports["3000/tcp"] ?? [];
  assert.ok(binding, docker("inspect", "--format", "{{.State.Status}} {{.State.Error}} {{json .HostConfig.PortBindings}} {{json .NetworkSettings.Ports}}", containerId));
  assert.equal(binding.HostIp, address);
  const start = docker("inspect", "--format", "{{.State.StartedAt}}", containerId);
  writeFileSync(join(state, "images.json"), JSON.stringify({
    format: "cloudpilot-image-registry-v1", images: { [imageId]: { imageId, tags: [], createdAt: start } },
  }));
  Object.assign(process.env, {
    BACKEND_ID: backendId, HOST_BIND_ADDRESS: address, RELEASE_OBSERVER_TOKEN: observerToken,
    BUILD_TOKEN: randomBytes(32).toString("hex"), RUNTIME_TOKEN: randomBytes(32).toString("hex"),
    STATE_ROOT: state, LOG_LEVEL: "silent",
  });
  if (process.platform === "win32" && !process.env.DOCKER_SOCKET) {
    process.env.DOCKER_SOCKET = "//./pipe/docker_engine";
  }
  // Probe from outside the workload bridge through the actual private published port.
  const probe = async () => {
    const response = await fetch(`http://${address}:${binding.HostPort}/`, { signal: AbortSignal.timeout(4000) });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "cloudpilot-retained");
  };
  async function observe() {
    const server = createServer(loadEnv()).listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const endpoint = `http://127.0.0.1:${server.address().port}/v1/release/running-runtimes`;
      const unauthorized = await fetch(endpoint);
      assert.equal(unauthorized.status, 401);
      const response = await fetch(endpoint, { headers: { authorization: `Bearer ${observerToken}` } });
      assert.equal(response.status, 200);
      return await response.json();
    } finally {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }
  const before = await observe();
  assert.deepEqual(before, { backend_id: backendId, bind_address: address, network_prefix: "cloudpilot", runtimes: [{
    container_id: containerId, image_id: imageId, runtime_id: runtimeId, deployment_id: deploymentId,
    project_id: projectId, workspace_id: workspaceId, attempt: "1", network_name: network, network_id: networkId,
    ports: { "3000/tcp": [binding] }, started_at: start, restart_count: 0,
  }] });
  await probe();
  assert.deepEqual(await observe(), before);
  await probe();
  console.log("PASS: authenticated Docker observations, private HTTP port and container start identity survived backend API handoff");
} finally {
  for (const cleanup of cleanups.reverse()) {
    try {
      cleanup();
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
