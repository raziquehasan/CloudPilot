import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";

import {
  createServer,
  type DockerApi,
  type IsolatedBackendApp,
  type SecureBuildDeps,
} from "../src/server.js";
import type { BackendEnv } from "../src/env.js";
import { DockerApiError, type DockerResponse } from "../src/docker-client.js";
import { createBuildKitArgs } from "../src/buildkit-args.js";
import { verifyBuildMetadata } from "../src/buildkit-artifact.js";
import { verifyArtifact } from "../src/artifact-verifier.js";
import { importVerifiedArtifact } from "../src/artifact-importer.js";
import type { readInfrastructureGeneration } from "../src/infrastructure-generation.js";

// ==================================================
// Fixtures
// ==================================================

const BUILD_TOKEN = "build-token-0123456789abcdef";
const RUNTIME_TOKEN = "runtime-token-0123456789abcdef";
const RELEASE_OBSERVER_TOKEN = "release-observer-token-0123456789abcdef";
const PROJECT_ID = "02dda312-fd33-4a81-a0c0-4a97bc0a6080";
const OTHER_PROJECT_ID = "934ca7a0-293d-4531-a478-a28268eac929";
const WORKSPACE_ID = "63f80524-a4b7-4409-8ce6-b7ac4c0f72eb";
const OTHER_WORKSPACE_ID = "18af4f5d-5d96-4df2-bfbe-ec069901ee27";
const NETWORK_NAME = `cloudpilot-net-${PROJECT_ID}`;
const NETWORK_LABELS = {
  "cloudpilot.projectId": PROJECT_ID,
  "cloudpilot.workspaceId": WORKSPACE_ID,
};

function imageId(seed: string): string {
  return `sha256:${seed.repeat(64).slice(0, 64)}`;
}

const MANAGED_ID = imageId("a");
const MANAGED_ID_2 = imageId("b");
const FOREIGN_ID = imageId("f");

interface FakeImage {
  Id: string;
  Size: number;
  Os: string;
  Architecture: string;
  RepoDigests: string[] | null;
  tags: string[];
}

interface FakeContainer {
  Id: string;
  ImageID: string;
  Name: string;
  Labels: Record<string, string>;
  inspection?: Record<string, unknown>;
  publishedPorts?: Array<{ IP: string; PublicPort: number }>;
}

interface FakeNetwork {
  Id: string;
  Name: string;
  Driver: string;
  Labels: Record<string, string>;
}

class FakeDocker implements DockerApi {
  images = new Map<string, FakeImage>();
  containers: FakeContainer[] = [];
  networks = new Map<string, FakeNetwork>();
  createdContainers: Array<{
    name: string;
    body: Record<string, unknown>;
  }> = [];
  deletedImages: string[] = [];
  deleteQueries: Array<Record<string, string | number | boolean | undefined>> = [];
  buildCalls = 0;
  nextBuildImageId = MANAGED_ID;
  failInspect = false;

  addNetwork(name: string, owned = true): FakeNetwork {
    const network: FakeNetwork = {
      Id: `net-${this.networks.size + 1}`,
      Name: name,
      Driver: "bridge",
      Labels: owned
        ? { ...NETWORK_LABELS, "cloudpilot.managed": "true", "cloudpilot.backend": "test-backend" }
        : {},
    };
    this.networks.set(name, network);
    return network;
  }

  addImage(id: string, tags: string[] = []): FakeImage {
    const image: FakeImage = {
      Id: id,
      Size: 1024,
      Os: "linux",
      Architecture: "amd64",
      RepoDigests: null,
      tags: [...tags],
    };
    this.images.set(id, image);
    return image;
  }

  private resolve(ref: string): FakeImage | null {
    const decoded = decodeURIComponent(ref);
    // Tag lookup first (repo:tag references).
    for (const image of this.images.values()) {
      if (image.tags.includes(decoded)) {
        return image;
      }
    }
    // Then immutable ID / unique prefix.
    const needle = decoded.startsWith("sha256:") ? decoded : decoded;
    const matches = [...this.images.values()].filter(
      (image) => image.Id === needle || image.Id.startsWith(needle),
    );
    return matches.length === 1 ? (matches[0] ?? null) : null;
  }

  async json<T = unknown>(
    method: string,
    apiPath: string,
    options?: {
      body?: NodeJS.ReadableStream | string | Buffer;
      headers?: Record<string, string>;
      query?: Record<string, string | number | boolean | undefined>;
      timeoutMs?: number;
    },
  ): Promise<{ status: number; data: T | null }> {
    const [pathOnly] = apiPath.split("?");
    const path = pathOnly ?? "";

    if (method === "GET" && path === "/_ping") {
      return { status: 200, data: "OK" as T };
    }

    if (method === "GET" && path.startsWith("/images/") && path.endsWith("/json")) {
      if (this.failInspect) {
        throw new DockerApiError(500, "simulated docker failure");
      }
      const ref = path.slice("/images/".length, -"/json".length);
      const image = this.resolve(ref);
      if (!image) {
        throw new DockerApiError(404, "no such image");
      }
      const { tags: _tags, ...inspect } = image;
      return { status: 200, data: inspect as T };
    }

    if (method === "GET" && path === "/containers/json") {
      const filters = options?.query?.filters;
      if (typeof filters === "string") {
        const wanted = new Set((JSON.parse(filters) as { ancestor?: string[] }).ancestor ?? []);
        return { status: 200, data: this.containers.filter((c) => wanted.has(c.ImageID)) as T };
      }
      return { status: 200, data: this.containers.map((c) => ({
        Id: c.Id, Labels: c.Labels, Ports: c.publishedPorts ?? [],
      })) as T };
    }

    if (method === "GET" && path.startsWith("/networks/")) {
      const name = decodeURIComponent(path.slice("/networks/".length));
      const network = this.networks.get(name);
      if (!network) {
        throw new DockerApiError(404, "network not found");
      }
      return { status: 200, data: network as T };
    }

    if (method === "POST" && path === "/networks/create") {
      const body = typeof options?.body === "string" ? JSON.parse(options.body) : {};
      const name = String(body.Name ?? "");
      if (this.networks.has(name)) {
        throw new DockerApiError(409, "network name already in use");
      }
      const network = this.addNetwork(name);
      network.Labels = (body.Labels ?? {}) as Record<string, string>;
      return { status: 201, data: { Id: network.Id } as T };
    }

    if (method === "GET" && path.startsWith("/containers/") && path.endsWith("/json")) {
      const id = decodeURIComponent(path.slice("/containers/".length, -"/json".length));
      const container = this.containers.find((c) => c.Id === id || c.Name === id);
      if (!container) {
        throw new DockerApiError(404, "no such container");
      }
      return {
        status: 200,
        data: {
          Id: container.Id,
          Name: `/${container.Name}`,
          State: { Status: "running", Running: true, ExitCode: 0 },
          Config: { Image: container.ImageID, Labels: container.Labels },
          NetworkSettings: { Ports: { "8080/tcp": [{ HostIp: "0.0.0.0", HostPort: "0" }] } },
          ...container.inspection,
        } as T,
      };
    }

    if (method === "DELETE" && path.startsWith("/images/")) {
      const ref = decodeURIComponent(path.slice("/images/".length));
      const image = this.resolve(ref);
      if (!image) {
        throw new DockerApiError(404, "no such image");
      }
      this.deleteQueries.push(options?.query ?? {});
      // Simulate Docker's own refusal semantics: a
      // non-forced delete of an in-use image fails.
      if (this.containers.some((c) => c.ImageID === image.Id)) {
        throw new DockerApiError(409, "image is being used by running containers");
      }
      this.deletedImages.push(image.Id);
      for (const other of this.images.values()) {
        other.tags = other.tags.filter((t) => !image.tags.includes(t) || other === image);
      }
      image.tags = [];
      this.images.delete(image.Id);
      return { status: 200, data: null };
    }

    if (method === "POST" && path.startsWith("/containers/create")) {
      const name = new URLSearchParams(path.split("?")[1] ?? "").get("name") ?? "";
      const body = typeof options?.body === "string" ? JSON.parse(options.body) : {};
      const id = `container-${this.createdContainers.length + 1}`;
      this.createdContainers.push({ name, body });
      this.containers.push({
        Id: id,
        ImageID: String(body.Image ?? ""),
        Name: name,
        Labels: (body.Labels ?? {}) as Record<string, string>,
      });
      return { status: 201, data: { Id: id } as T };
    }

    if (
      method === "POST" &&
      path.startsWith("/containers/") &&
      (path.includes("/stop") || path.includes("/restart"))
    ) {
      return { status: 204, data: null as T };
    }

    if (method === "DELETE" && path.startsWith("/containers/")) {
      const id = decodeURIComponent(path.slice("/containers/".length).split("?")[0] ?? "");
      this.containers = this.containers.filter((c) => c.Id !== id && c.Name !== id);
      return { status: 204, data: null as T };
    }

    throw new DockerApiError(500, `FakeDocker: unhandled ${method} ${path}`);
  }

  async request(
    method: string,
    apiPath: string,
    options?: {
      body?: NodeJS.ReadableStream | string | Buffer;
      headers?: Record<string, string>;
      query?: Record<string, string | number | boolean | undefined>;
      timeoutMs?: number;
    },
  ): Promise<DockerResponse> {
    const [pathOnly, queryString] = apiPath.split("?");
    const path = pathOnly ?? "";

    if (method === "POST" && path.startsWith("/build")) {
      this.buildCalls += 1;
      const params = new URLSearchParams(queryString ?? "");
      const tag = params.get("t") ?? "";
      // Drain the context body like a real daemon would.
      const body = options?.body;
      if (body && typeof (body as Readable).resume === "function") {
        (body as Readable).resume();
      }
      const id = this.nextBuildImageId;
      const existing = this.images.get(id);
      if (existing) {
        existing.tags.push(tag);
      } else {
        this.addImage(id, [tag]);
      }
      const lines = [
        '{"stream":"Step 1/2 : FROM scratch"}\n',
        '{"stream":" ---> built"}\n',
      ];
      return {
        status: 200,
        headers: {},
        body: Readable.from(lines),
      };
    }

    if (method === "POST" && path.includes("/start")) {
      return { status: 204, headers: {}, body: Readable.from([]) };
    }

    if (method === "POST" && path.includes("/stop")) {
      return { status: 204, headers: {}, body: Readable.from([]) };
    }

    if (method === "DELETE" && path.startsWith("/containers/")) {
      const id = decodeURIComponent(path.slice("/containers/".length).split("?")[0] ?? "");
      this.containers = this.containers.filter((c) => c.Id !== id && c.Name !== id);
      return { status: 204, headers: {}, body: Readable.from([]) };
    }

    if (method === "GET" && path.includes("/logs")) {
      return { status: 200, headers: {}, body: Readable.from([]) };
    }

    throw new DockerApiError(500, `FakeDocker: unhandled ${method} ${apiPath}`);
  }
}

// ==================================================
// Helpers
// ==================================================

function testEnv(stateRoot: string, workRoot: string): BackendEnv {
  return {
    NODE_ENV: "test",
    PORT: 0,
    BACKEND_ID: "test-backend",
    DOCKER_SOCKET: "/nonexistent/docker.sock",
    BUILD_TOKEN: BUILD_TOKEN,
    RUNTIME_TOKEN: RUNTIME_TOKEN,
    WORK_ROOT: workRoot,
    STATE_ROOT: stateRoot,
    RUNTIME_NETWORK_PREFIX: "cloudpilot",
    HOST_BIND_ADDRESS: "0.0.0.0",
    MAX_CONTEXT_BYTES: 1024 * 1024,
    MAX_CONTEXT_FILES: 1000,
    BUILD_TIMEOUT_MS: 60_000,
    CONTAINER_START_TIMEOUT_MS: 10_000,
    VERIFIED_ARTIFACT_IMPORT_ENABLED: false,
    MAX_CONCURRENT_BUILDS: 1,
    BUILD_MEMORY_MB: 1536,
    BUILD_CPU_LIMIT: 1.5,
    EGRESS_RESTRICTED: false,
    DEDICATED_HOST: false,
    LOG_LEVEL: "silent",
  } as BackendEnv;
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function seedRegistry(stateRoot: string, entries: Array<{ id: string; tags: string[] }>): void {
  mkdirSync(stateRoot, { recursive: true });
  const images = Object.fromEntries(
    entries.map(({ id, tags }) => [
      id,
      { imageId: id, tags, createdAt: new Date().toISOString() },
    ]),
  );
  writeFileSync(
    join(stateRoot, "images.json"),
    `${JSON.stringify({ format: "cloudpilot-image-registry-v1", images })}\n`,
  );
}

async function withServer(
  env: BackendEnv,
  docker: FakeDocker,
  fn: (base: string, app: IsolatedBackendApp) => Promise<void>,
  buildDeps?: SecureBuildDeps,
  generationReader?: typeof readInfrastructureGeneration,
): Promise<void> {
  const app = createServer(env, docker, buildDeps, generationReader);
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await fn(`http://127.0.0.1:${port}`, app);
  } finally {
    await app.flushState();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function fixture(): { env: BackendEnv; docker: FakeDocker; stateRoot: string } {
  const root = tempDir("cp-own-");
  const stateRoot = join(root, "state");
  const workRoot = join(root, "work");
  mkdirSync(workRoot, { recursive: true });
  const docker = new FakeDocker();
  docker.addNetwork(NETWORK_NAME);
  return { env: testEnv(stateRoot, workRoot), docker, stateRoot };
}

test("release observer reads a running private-IP binding and enforces backend and image ownership", async () => {
  const { env, docker, stateRoot } = fixture();
  env.RELEASE_OBSERVER_TOKEN = RELEASE_OBSERVER_TOKEN;
  env.HOST_BIND_ADDRESS = "172.31.14.213";
  const network = docker.networks.get(NETWORK_NAME)!;
  network.Id = "c".repeat(64);
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: [] }]);
  docker.addImage(MANAGED_ID);
  docker.addImage(FOREIGN_ID);
  const Id = "d".repeat(64);
  const StartedAt = "2026-01-01T00:00:00.123456789Z";
  const binding = { HostIp: env.HOST_BIND_ADDRESS, HostPort: "32768" };
  const container: FakeContainer = {
    Id, ImageID: MANAGED_ID, Name: "release-fixture",
    Labels: {
      ...NETWORK_LABELS,
      "cloudpilot.managed": "true",
      "cloudpilot.backend": env.BACKEND_ID,
      "cloudpilot.image-id": MANAGED_ID,
      "cloudpilot.runtimeInstanceId": "00000001-1000-4000-8000-000000000001",
      "cloudpilot.deploymentId": "00000002-1000-4000-8000-000000000002",
      "cloudpilot.attempt": "1",
    },
    inspection: {
      Image: MANAGED_ID, HostConfig: { Privileged: false }, RestartCount: 0,
      State: { Status: "running", Running: true, StartedAt },
      NetworkSettings: {
        Networks: { [NETWORK_NAME]: { NetworkID: network.Id } },
        Ports: { "3000/tcp": [binding], "8080/tcp": null },
      },
    },
  };
  docker.containers.push(container);
  await withServer(env, docker, async (base) => {
    const inventory = (token: string) => fetch(`${base}/v1/release/running-runtimes`, { headers: auth(token) });
    for (const token of [BUILD_TOKEN, RUNTIME_TOKEN, "incorrect-token"]) {
      assert.equal((await inventory(token)).status, 401);
    }
    const read = await inventory(RELEASE_OBSERVER_TOKEN);
    assert.equal(read.status, 200);
    assert.equal(read.headers.get("cache-control"), "no-store");
    assert.deepEqual(await read.json(), {
      backend_id: env.BACKEND_ID, bind_address: env.HOST_BIND_ADDRESS, network_prefix: "cloudpilot",
      runtimes: [{
        container_id: Id, image_id: MANAGED_ID, runtime_id: container.Labels["cloudpilot.runtimeInstanceId"],
        deployment_id: container.Labels["cloudpilot.deploymentId"], project_id: PROJECT_ID, workspace_id: WORKSPACE_ID,
        attempt: "1", network_name: NETWORK_NAME, network_id: network.Id, ports: { "3000/tcp": [binding] },
        started_at: StartedAt, restart_count: 0,
      }],
    });
    assert.equal((await fetch(`${base}/v1/containers/${Id}`, {
      method: "DELETE", headers: auth(RELEASE_OBSERVER_TOKEN),
    })).status, 401);
    docker.containers.push({
      Id: "e".repeat(64), Name: "unapproved-runtime", ImageID: MANAGED_ID, Labels: {},
      publishedPorts: [{ IP: env.HOST_BIND_ADDRESS, PublicPort: 32769 }],
    });
    assert.equal((await inventory(RELEASE_OBSERVER_TOKEN)).status, 409);
    docker.containers.pop();
    container.Labels["cloudpilot.backend"] = "wrong-backend";
    assert.equal((await inventory(RELEASE_OBSERVER_TOKEN)).status, 409);
    container.Labels["cloudpilot.backend"] = env.BACKEND_ID;
    network.Labels["cloudpilot.workspaceId"] = OTHER_WORKSPACE_ID;
    assert.equal((await inventory(RELEASE_OBSERVER_TOKEN)).status, 409);
    network.Labels["cloudpilot.workspaceId"] = WORKSPACE_ID;
    docker.failInspect = true;
    assert.equal((await inventory(RELEASE_OBSERVER_TOKEN)).status, 502);
    docker.failInspect = false;
    container.inspection!.Image = FOREIGN_ID;
    container.Labels["cloudpilot.image-id"] = FOREIGN_ID;
    assert.equal((await inventory(RELEASE_OBSERVER_TOKEN)).status, 409);
    assert.equal(docker.containers[0]?.Id, Id);
  });
});

/** Minimal valid ustar archive containing one file. */
function tarWithFile(name: string, content: string): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  const size = Buffer.byteLength(content, "utf8");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.write("        ", 148, 8, "ascii");
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const byte of header) {
    sum += byte;
  }
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  const data = Buffer.from(content, "utf8");
  const padding = (512 - (size % 512)) % 512;
  return Buffer.concat([header, data, Buffer.alloc(padding), Buffer.alloc(1024)]);
}

const BUILD_METADATA = {
  imageTag: "cp/test/app:attempt-1",
  platform: "linux/amd64",
  dockerfileRelativePath: "Dockerfile",
  buildArgs: {},
};

function createContainerBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const { labels = {}, ...fields } = overrides;
  return {
    imageId: MANAGED_ID,
    imageTag: "cp/test/app:attempt-1",
    name: "cp-tenant-test-web",
    labels: { ...NETWORK_LABELS, ...(labels as Record<string, string>) },
    networkName: NETWORK_NAME,
    containerPort: 8080,
    hostPort: 0,
    bindHost: "0.0.0.0",
    env: {},
    cpuLimit: 1,
    memoryLimitMb: 256,
    pidsLimit: 128,
    ...fields,
  };
}

// ==================================================
// Image inspection ownership
// ==================================================

test("GET image returns 404 for foreign image without provenance", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(FOREIGN_ID, ["foreign:latest"]);
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: ["cp/test/app:attempt-1"] }]);

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/images/${encodeURIComponent("foreign:latest")}`, {
      headers: auth(BUILD_TOKEN),
    });
    assert.equal(res.status, 404);
  });
});

test("GET image returns 404 for foreign image carrying spoofed cloudpilot labels", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(FOREIGN_ID, ["spoofed:latest"]);
  seedRegistry(stateRoot, []);

  await withServer(env, docker, async (base) => {
    for (const token of [BUILD_TOKEN, RUNTIME_TOKEN]) {
      const res = await fetch(`${base}/v1/images/${encodeURIComponent("spoofed:latest")}`, {
        headers: auth(token),
      });
      assert.equal(res.status, 404);
    }
  });
});

test("GET image returns metadata for managed image", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(MANAGED_ID, ["cp/test/app:attempt-1"]);
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: ["cp/test/app:attempt-1"] }]);

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/images/${encodeURIComponent("cp/test/app:attempt-1")}`, {
      headers: auth(RUNTIME_TOKEN),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { exists: boolean; imageId: string };
    assert.equal(body.exists, true);
    assert.equal(body.imageId, MANAGED_ID);
  });
});

test("GET image by immutable ID works for managed image", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(MANAGED_ID, ["cp/test/app:attempt-1"]);
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: ["cp/test/app:attempt-1"] }]);

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/images/${encodeURIComponent(MANAGED_ID)}`, {
      headers: auth(RUNTIME_TOKEN),
    });
    assert.equal(res.status, 200);
  });
});

test("registry persists across backend restarts", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(MANAGED_ID, ["cp/test/app:attempt-1"]);
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: ["cp/test/app:attempt-1"] }]);

  // First "process": verify managed.
  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/images/${encodeURIComponent(MANAGED_ID)}`, {
      headers: auth(BUILD_TOKEN),
    });
    assert.equal(res.status, 200);
  });

  // Second "process" against the same STATE_ROOT.
  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/images/${encodeURIComponent(MANAGED_ID)}`, {
      headers: auth(BUILD_TOKEN),
    });
    assert.equal(res.status, 200);
  });
});

test("corrupt registry file quarantines and fails closed", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(MANAGED_ID, ["cp/test/app:attempt-1"]);
  mkdirSync(stateRoot, { recursive: true });
  writeFileSync(join(stateRoot, "images.json"), "{not json!!");

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/images/${encodeURIComponent(MANAGED_ID)}`, {
      headers: auth(BUILD_TOKEN),
    });
    // Image exists in Docker but provenance was lost —
    // it must be treated as unmanaged.
    assert.equal(res.status, 404);
  });
});

test("a valid entry before corrupt registry data grants no ownership to API operations", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(MANAGED_ID, ["fixture:valid"]);
  mkdirSync(stateRoot, { recursive: true });
  writeFileSync(join(stateRoot, "images.json"), JSON.stringify({
    format: "cloudpilot-image-registry-v1", images: {
      [MANAGED_ID]: { imageId: MANAGED_ID, tags: ["fixture:valid"], createdAt: "fixture" },
      [FOREIGN_ID]: { imageId: FOREIGN_ID, tags: [0], createdAt: "fixture" },
    },
  }));
  await withServer(env, docker, async (base) => {
    const image = `${base}/v1/images/${encodeURIComponent(MANAGED_ID)}`;
    assert.equal((await fetch(image, { headers: auth(RUNTIME_TOKEN) })).status, 404);
    assert.equal((await fetch(image, { method: "DELETE", headers: auth(BUILD_TOKEN) })).status, 404);
    assert.equal((await fetch(`${base}/v1/containers`, {
      method: "POST", headers: { ...auth(RUNTIME_TOKEN), "content-type": "application/json" },
      body: JSON.stringify(createContainerBody({ imageId: MANAGED_ID, imageTag: "fixture:valid" })),
    })).status, 404);
    assert.deepEqual(docker.deletedImages, []);
    assert.deepEqual(docker.createdContainers, []);
  });
});

// ==================================================
// Image deletion
// ==================================================

test("DELETE rejects foreign image without calling Docker delete", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(FOREIGN_ID, ["foreign:latest"]);
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: [] }]);

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/images/${encodeURIComponent("foreign:latest")}`, {
      method: "DELETE",
      headers: auth(BUILD_TOKEN),
    });
    assert.equal(res.status, 404);
    assert.equal(docker.deletedImages.length, 0);
    assert.ok(docker.images.has(FOREIGN_ID));
  });
});

test("DELETE managed image succeeds with noprune and no force", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(MANAGED_ID, ["cp/test/app:attempt-1"]);
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: ["cp/test/app:attempt-1"] }]);

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/images/${encodeURIComponent("cp/test/app:attempt-1")}`, {
      method: "DELETE",
      headers: auth(BUILD_TOKEN),
    });
    assert.equal(res.status, 204);
    assert.deepEqual(docker.deletedImages, [MANAGED_ID]);
    const query = docker.deleteQueries[0] ?? {};
    assert.equal(query.noprune, 1);
    assert.equal(query.force, undefined);
    assert.equal(docker.images.has(MANAGED_ID), false);

    // Registry entry removed — a restarted backend agrees.
    const registryFile = JSON.parse(
      readFileSync(join(stateRoot, "images.json"), "utf8"),
    ) as { images: Record<string, unknown> };
    assert.equal(registryFile.images[MANAGED_ID], undefined);
  });
});

test("DELETE refuses while a stopped container references the image", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(MANAGED_ID, ["cp/test/app:attempt-1"]);
  docker.containers.push({ Id: "c-stopped", ImageID: MANAGED_ID, Name: "old", Labels: {} });
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: ["cp/test/app:attempt-1"] }]);

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/images/${encodeURIComponent(MANAGED_ID)}`, {
      method: "DELETE",
      headers: auth(BUILD_TOKEN),
    });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, "image_in_use");
    assert.equal(docker.deletedImages.length, 0);
    assert.ok(docker.images.has(MANAGED_ID));
  });
});

test("DELETE refuses while a running container references the image", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(MANAGED_ID, ["cp/test/app:attempt-1"]);
  docker.containers.push({ Id: "c-running", ImageID: MANAGED_ID, Name: "live", Labels: {} });
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: ["cp/test/app:attempt-1"] }]);

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/images/${encodeURIComponent("cp/test/app:attempt-1")}`, {
      method: "DELETE",
      headers: auth(BUILD_TOKEN),
    });
    assert.equal(res.status, 409);
    assert.equal(docker.deletedImages.length, 0);
  });
});

test("DELETE shared image ID via second managed tag", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(MANAGED_ID, ["cp/test/app:v1", "cp/test/app:v2"]);
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: ["cp/test/app:v1", "cp/test/app:v2"] }]);

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/images/${encodeURIComponent("cp/test/app:v2")}`, {
      method: "DELETE",
      headers: auth(BUILD_TOKEN),
    });
    assert.equal(res.status, 204);
    assert.deepEqual(docker.deletedImages, [MANAGED_ID]);
  });
});

test("DELETE with runtime token is rejected", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(MANAGED_ID, ["cp/test/app:attempt-1"]);
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: [] }]);

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/images/${encodeURIComponent(MANAGED_ID)}`, {
      method: "DELETE",
      headers: auth(RUNTIME_TOKEN),
    });
    assert.equal(res.status, 401);
    assert.equal(docker.deletedImages.length, 0);
  });
});

test("DELETE fails closed when Docker inspection fails", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(MANAGED_ID, ["cp/test/app:attempt-1"]);
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: [] }]);
  docker.failInspect = true;

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/images/${encodeURIComponent(MANAGED_ID)}`, {
      method: "DELETE",
      headers: auth(BUILD_TOKEN),
    });
    assert.equal(res.status, 502);
    assert.equal(docker.deletedImages.length, 0);
  });
});

// ==================================================
// Container creation ownership
// ==================================================

test("container create rejects foreign image", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(FOREIGN_ID, ["foreign:latest"]);
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: [] }]);

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/containers`, {
      method: "POST",
      headers: { ...auth(RUNTIME_TOKEN), "content-type": "application/json" },
      body: JSON.stringify(createContainerBody({ imageId: "foreign:latest", imageTag: "foreign:latest" })),
    });
    assert.equal(res.status, 404);
    assert.equal(docker.createdContainers.length, 0);
  });
});

test("container create rejects managed-tagged foreign image (mutable tag repoint)", async () => {
  const { env, docker, stateRoot } = fixture();
  // Tag "cp/test/app:attempt-1" now resolves to a FOREIGN
  // image id — the registry only trusts immutable IDs.
  docker.addImage(MANAGED_ID, []);
  docker.addImage(FOREIGN_ID, ["cp/test/app:attempt-1"]);
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: ["cp/test/app:attempt-1"] }]);

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/containers`, {
      method: "POST",
      headers: { ...auth(RUNTIME_TOKEN), "content-type": "application/json" },
      body: JSON.stringify(createContainerBody({ imageId: "cp/test/app:attempt-1" })),
    });
    assert.equal(res.status, 404);
    assert.equal(docker.createdContainers.length, 0);
  });
});

test("container create pins immutable image ID and backend labels win", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(MANAGED_ID, ["cp/test/app:attempt-1"]);
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: ["cp/test/app:attempt-1"] }]);

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/containers`, {
      method: "POST",
      headers: { ...auth(RUNTIME_TOKEN), "content-type": "application/json" },
      body: JSON.stringify(
        createContainerBody({
          imageId: "cp/test/app:attempt-1",
          labels: {
            "cloudpilot.managed": "false",
            "cloudpilot.image-id": "sha256:spoofed",
            "tenant.label": "keepme",
          },
        }),
      ),
    });
    assert.equal(res.status, 201);
    assert.equal(docker.createdContainers.length, 1);
    const created = docker.createdContainers[0]!;
    const body = created.body as {
      Image: string;
      User: string;
      Labels: Record<string, string>;
      HostConfig: {
        Runtime: string;
        NetworkMode: string;
        Mounts: Array<{ Source: string; Target: string; ReadOnly: boolean }>;
      };
    };
    // Image pinned to resolved immutable ID, not the tag.
    assert.equal(body.Image, MANAGED_ID);
    // Backend-owned labels cannot be overridden.
    assert.equal(body.Labels["cloudpilot.managed"], "true");
    assert.equal(body.Labels["cloudpilot.backend"], "test-backend");
    assert.equal(body.Labels["cloudpilot.image-id"], MANAGED_ID);
    assert.equal(body.Labels["tenant.label"], "keepme");
    // gVisor runtime, non-root user, read-only DNS mount,
    // network pinned to the owned network ID.
    assert.equal(body.User, "1000:1000");
    assert.equal(body.HostConfig.Runtime, "runsc");
    assert.equal(body.HostConfig.NetworkMode, "net-1");
    assert.deepEqual(body.HostConfig.Mounts, [
      {
        Type: "bind",
        Source: "/etc/cloudpilot/runtime/resolv.conf",
        Target: "/etc/resolv.conf",
        ReadOnly: true,
      },
    ]);
  });
});

test("container create accepts immutable image ID directly", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(MANAGED_ID, ["cp/test/app:attempt-1"]);
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: ["cp/test/app:attempt-1"] }]);

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/containers`, {
      method: "POST",
      headers: { ...auth(RUNTIME_TOKEN), "content-type": "application/json" },
      body: JSON.stringify(createContainerBody({ imageId: MANAGED_ID })),
    });
    assert.equal(res.status, 201);
    const body = docker.createdContainers[0]!.body as { Image: string };
    assert.equal(body.Image, MANAGED_ID);
  });
});

test("container create with build token is rejected", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(MANAGED_ID, ["cp/test/app:attempt-1"]);
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: [] }]);

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/containers`, {
      method: "POST",
      headers: { ...auth(BUILD_TOKEN), "content-type": "application/json" },
      body: JSON.stringify(createContainerBody()),
    });
    assert.equal(res.status, 401);
    assert.equal(docker.createdContainers.length, 0);
  });
});

// ==================================================
// Concurrency
// ==================================================

test("concurrent create and delete on same image stay consistent", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(MANAGED_ID, ["cp/test/app:attempt-1"]);
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: ["cp/test/app:attempt-1"] }]);

  await withServer(env, docker, async (base) => {
    const [createRes, deleteRes] = await Promise.all([
      fetch(`${base}/v1/containers`, {
        method: "POST",
        headers: { ...auth(RUNTIME_TOKEN), "content-type": "application/json" },
        body: JSON.stringify(createContainerBody({ name: "cp-tenant-race" })),
      }),
      fetch(`${base}/v1/images/${encodeURIComponent(MANAGED_ID)}`, {
        method: "DELETE",
        headers: auth(BUILD_TOKEN),
      }),
    ]);

    const createStatus = createRes.status;
    const deleteStatus = deleteRes.status;

    if (createStatus === 201) {
      // Create won the lock: the delete must have seen
      // the new container and refused.
      assert.equal(deleteStatus, 409);
      assert.equal(docker.deletedImages.length, 0);
    } else {
      // Delete won: create must fail closed.
      assert.equal(createStatus, 404);
      assert.equal(deleteStatus, 204);
    }
  });
});

// ==================================================
// Build -> verify -> import -> register -> lifecycle
// ==================================================

const MANIFEST_DIGEST = `sha256:${"c".repeat(64)}`;
const CONFIG_DIGEST = `sha256:${"d".repeat(64)}`;

function secureBuildDeps(
  overrides: Partial<SecureBuildDeps> = {},
): SecureBuildDeps {
  return {
    executeBuildKit: async (_request, options) => {
      options.onLog?.("#1 building");
      return { exitCode: 0, status: "SUCCESS" };
    },
    importVerifiedArtifact: async (_docker, request) => ({
      imageId: MANAGED_ID,
      imageTag: request.imageTag,
      imageSizeBytes: 4096,
      manifestDigest: MANIFEST_DIGEST,
      configDigest: CONFIG_DIGEST,
    }),
    verifierPath: "/nonexistent/verifier.py",
    ...overrides,
  };
}

function postBuild(base: string, metadata = BUILD_METADATA): Promise<Response> {
  return fetch(`${base}/v1/builds`, {
    method: "POST",
    headers: {
      ...auth(BUILD_TOKEN),
      "content-type": "application/x-tar",
      "x-cloudpilot-build": JSON.stringify(metadata),
    },
    body: tarWithFile("Dockerfile", "FROM scratch\n"),
  });
}

test("secure build: BuildKit -> verified import -> registry -> lifecycle", async () => {
  const { env, docker, stateRoot } = fixture();
  env.VERIFIED_ARTIFACT_IMPORT_ENABLED = true;
  const buildRequests: unknown[] = [];
  const deps = secureBuildDeps({
    executeBuildKit: async (request, options) => {
      buildRequests.push(request);
      assert.equal(options.timeoutMs, env.BUILD_TIMEOUT_MS);
      options.onLog?.("#1 building");
      return { exitCode: 0, status: "SUCCESS" };
    },
    importVerifiedArtifact: async (client, request) => {
      assert.equal(request.timeoutMs, 120_000);
      return secureBuildDeps().importVerifiedArtifact!(client, request);
    },
  });

  await withServer(env, docker, async (base) => {
    const metadata = { ...BUILD_METADATA, timeoutMs: env.BUILD_TIMEOUT_MS + 10_000 };
    const buildRes = await postBuild(base, metadata);
    assert.equal(buildRes.status, 200);
    const ndjson = await buildRes.text();
    const records = ndjson
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const result = records.find((r) => r.type === "result");
    assert.ok(result, "expected a result record");
    assert.equal(result.artifactType, "DOCKER_IMAGE_STORE");
    assert.equal(result.imageId, MANAGED_ID);
    assert.equal(result.imageDigest, MANIFEST_DIGEST);
    assert.equal(result.imageSizeBytes, 4096);
    assert.equal(result.platform, "linux/amd64");

    // BuildKit received the extracted context and the
    // immutable-output paths — never the Docker /build API.
    const request = buildRequests[0] as {
      contextDir: string;
      imageTag: string;
      artifactPath: string;
      metadataPath: string;
    };
    assert.equal(request.imageTag, BUILD_METADATA.imageTag);
    assert.ok(request.artifactPath.endsWith("image.tar"));
    assert.ok(request.metadataPath.endsWith("metadata.json"));

    // The imported image must exist in Docker for
    // inspect/delete to work — simulate the load.
    docker.addImage(MANAGED_ID, [BUILD_METADATA.imageTag]);

    // Managed: inspect works and reports the verified digest.
    const inspect = await fetch(
      `${base}/v1/images/${encodeURIComponent(BUILD_METADATA.imageTag)}`,
      { headers: auth(RUNTIME_TOKEN) },
    );
    assert.equal(inspect.status, 200);
    const inspectBody = (await inspect.json()) as { digest: string | null };
    assert.equal(inspectBody.digest, MANIFEST_DIGEST);

    // And delete works.
    const del = await fetch(
      `${base}/v1/images/${encodeURIComponent(MANAGED_ID)}`,
      { method: "DELETE", headers: auth(BUILD_TOKEN) },
    );
    assert.equal(del.status, 204);
  }, deps);
});

test("a build reports registration failure and the image stays unavailable until a durable retry", async () => {
  const { env, docker, stateRoot } = fixture();
  env.VERIFIED_ARTIFACT_IMPORT_ENABLED = true;
  docker.addImage(MANAGED_ID, [BUILD_METADATA.imageTag]);
  const registryPath = join(stateRoot, "images.json");
  await withServer(env, docker, async (base) => {
    mkdirSync(registryPath, { recursive: true });
    try {
      const failed = (await (await postBuild(base, BUILD_METADATA)).text()).trim().split("\n").map(line => JSON.parse(line));
      assert.ok(failed.some(record => record.type === "error" && record.code === "REGISTRATION_FAILED"));
      assert.ok(failed.every(record => record.type !== "result"));
      const lookup = await fetch(`${base}/v1/images/${encodeURIComponent(MANAGED_ID)}`, { headers: auth(RUNTIME_TOKEN) });
      assert.equal(lookup.status, 404);
    } finally {
      rmdirSync(registryPath);
    }
    const retried = (await (await postBuild(base, BUILD_METADATA)).text()).trim().split("\n").map(line => JSON.parse(line));
    assert.ok(retried.some(record => record.type === "result" && record.imageId === MANAGED_ID));
    assert.equal(JSON.parse(readFileSync(registryPath, "utf8")).images[MANAGED_ID].imageId, MANAGED_ID);
  }, secureBuildDeps());
});

test("secure build accepts actual worker image tag format", async () => {
  const { env, docker } = fixture();
  env.VERIFIED_ARTIFACT_IMPORT_ENABLED = true;

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/builds`, {
      method: "POST",
      headers: {
        ...auth(BUILD_TOKEN),
        "content-type": "application/x-tar",
        "x-cloudpilot-build": JSON.stringify({
          ...BUILD_METADATA,
          imageTag: WORKER_IMAGE_TAG,
        }),
      },
      body: tarWithFile("Dockerfile", "FROM scratch\n"),
    });
    assert.equal(res.status, 200);
    const records = (await res.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const result = records.find((r) => r.type === "result");
    assert.ok(result, "expected a result record");
    assert.equal(result.imageId, MANAGED_ID);

    // Simulate the daemon-side load, then the tag must
    // resolve through the managed registry.
    docker.addImage(MANAGED_ID, [WORKER_IMAGE_TAG]);
    const inspect = await fetch(
      `${base}/v1/images/${encodeURIComponent(WORKER_IMAGE_TAG)}`,
      { headers: auth(RUNTIME_TOKEN) },
    );
    assert.equal(inspect.status, 200);
  }, secureBuildDeps());
});

test("quiet BuildKit sends an empty NDJSON heartbeat until execution settles", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { env, docker } = fixture();
  env.VERIFIED_ARTIFACT_IMPORT_ENABLED = true;
  const release = Promise.withResolvers<void>();
  const deps = secureBuildDeps({
    async executeBuildKit() {
      await release.promise;
      return { exitCode: 0, status: "SUCCESS" };
    },
  });
  await withServer(env, docker, async base => {
    const response = await postBuild(base);
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    try {
      t.mock.timers.tick(15_000);
      const heartbeat = await reader.read();
      assert.equal(new TextDecoder().decode(heartbeat.value), "\n");
      release.resolve();
      const decoder = new TextDecoder();
      let terminal = "";
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        terminal += decoder.decode(chunk.value, { stream: true });
      }
      terminal += decoder.decode();
      assert.match(terminal, /"type":"result"/u);
    } finally {
      release.resolve();
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }, deps);
});

test("build fails closed when verified import is disabled", async () => {
  const { env, docker } = fixture();
  env.VERIFIED_ARTIFACT_IMPORT_ENABLED = false;

  await withServer(env, docker, async (base) => {
    const res = await postBuild(base);
    assert.equal(res.status, 200);
    const records = (await res.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const error = records.find((r) => r.type === "error");
    assert.equal(error?.code, "ARTIFACT_IMPORT_NOT_READY");
    assert.equal(records.find((r) => r.type === "result"), undefined);
  }, secureBuildDeps());
});

test("build failure status is forwarded without import", async () => {
  const { env, docker } = fixture();
  env.VERIFIED_ARTIFACT_IMPORT_ENABLED = true;
  let importCalled = false;

  await withServer(env, docker, async (base) => {
    const res = await postBuild(base);
    const records = (await res.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const error = records.find((r) => r.type === "error");
    assert.equal(error?.code, "BUILD_TIMEOUT");
    assert.equal(importCalled, false);
  }, secureBuildDeps({
    executeBuildKit: async () => ({ exitCode: null, status: "BUILD_TIMEOUT" }),
    importVerifiedArtifact: async () => {
      importCalled = true;
      throw new Error("must not be called");
    },
  }));
});

test("build cancellation propagates to BuildKit", async () => {
  const { env, docker } = fixture();
  env.VERIFIED_ARTIFACT_IMPORT_ENABLED = true;
  let sawAbort = false;

  await withServer(env, docker, async (base) => {
    const res = await postBuild(base);
    // Consume the stream; the fake executor records abort.
    await res.text();
    assert.equal(sawAbort, true);
  }, secureBuildDeps({
    executeBuildKit: async (_request, options) => {
      options.signal?.addEventListener("abort", () => {
        sawAbort = true;
      });
      // Simulate the client going away mid-build.
      options.signal?.dispatchEvent?.(new Event("abort"));
      (options.signal as AbortSignal | undefined)?.throwIfAborted?.();
      return { exitCode: null, status: "BUILD_CANCELLED" };
    },
  }));
});

test("concurrent builds respect MAX_CONCURRENT_BUILDS=1", async () => {
  const { env, docker } = fixture();
  env.VERIFIED_ARTIFACT_IMPORT_ENABLED = true;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  await withServer(env, docker, async (base) => {
    const first = postBuild(base);
    // Give the first request time to occupy the slot.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const second = await postBuild(base);
    assert.equal(second.status, 429);
    release();
    const firstRes = await first;
    assert.equal(firstRes.status, 200);
  }, secureBuildDeps({
    executeBuildKit: async () => {
      await gate;
      return { exitCode: 0, status: "SUCCESS" };
    },
  }));
});

// ==================================================
// BuildKit argument construction (reconstructed module)
// ==================================================

const BUILDKIT_REQUEST = {
  contextDir: "/work/build-abc/src",
  artifactPath: "/work/build-abc/image.tar",
  metadataPath: "/work/build-abc/metadata.json",
  platform: "linux/amd64",
  imageTag: "cloudpilot/project-123:abc-def-1",
  dockerfileRelativePath: "Dockerfile",
  buildArgs: { FOO: "bar" },
  target: null,
};

test("buildkit args use the patched daemon socket and docker output", () => {
  const args = createBuildKitArgs(BUILDKIT_REQUEST);
  const joined = args.join(" ");
  assert.ok(joined.includes("unix:///run/cloudpilot-buildkit-patched/buildkitd.sock"));
  assert.ok(joined.includes("type=docker,name=cloudpilot/project-123:abc-def-1"));
  assert.ok(joined.includes("--no-cache"));
  assert.ok(joined.includes("build-arg:FOO=bar"));
});

test("buildkit args reject non-amd64 platforms", () => {
  assert.throws(
    () => createBuildKitArgs({ ...BUILDKIT_REQUEST, platform: "linux/arm64" }),
    /UNSUPPORTED_BUILD_PLATFORM/,
  );
});

test("buildkit args reject invalid image tags", () => {
  for (const tag of ["", "NoTag", "UPPER:tag", "a".repeat(300) + ":t"]) {
    assert.throws(
      () => createBuildKitArgs({ ...BUILDKIT_REQUEST, imageTag: tag }),
      /INVALID_IMAGE_TAG/,
    );
  }
});

test("buildkit args reject traversal and absolute dockerfile paths", () => {
  for (const p of ["../Dockerfile", "/etc/Dockerfile", "a/../b", "a\\b"]) {
    assert.throws(
      () => createBuildKitArgs({ ...BUILDKIT_REQUEST, dockerfileRelativePath: p }),
      /INVALID_DOCKERFILE_PATH/,
    );
  }
});

test("buildkit args reject invalid build args and targets", () => {
  assert.throws(
    () => createBuildKitArgs({ ...BUILDKIT_REQUEST, buildArgs: { "1BAD": "x" } }),
    /INVALID_BUILD_ARG/,
  );
  assert.throws(
    () => createBuildKitArgs({ ...BUILDKIT_REQUEST, target: "bad target!" }),
    /INVALID_BUILD_TARGET/,
  );
  const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`K${i}`, "v"]));
  assert.throws(
    () => createBuildKitArgs({ ...BUILDKIT_REQUEST, buildArgs: many }),
    /TOO_MANY_BUILD_ARGS/,
  );
});

// ==================================================
// BuildKit metadata verification (reconstructed module)
// ==================================================

function buildkitMetadata(tag: string) {
  return {
    "containerimage.config.digest": CONFIG_DIGEST,
    "containerimage.digest": MANIFEST_DIGEST,
    "containerimage.descriptor": {
      digest: MANIFEST_DIGEST,
      mediaType: "application/vnd.docker.distribution.manifest.v2+json",
      size: 1234,
      platform: { os: "linux", architecture: "amd64" },
    },
    "image.name": tag,
  };
}

test("build metadata verifies digest consistency and tag binding", () => {
  const verified = verifyBuildMetadata(
    buildkitMetadata(BUILD_METADATA.imageTag),
    BUILD_METADATA.imageTag,
  );
  assert.equal(verified.manifestDigest, MANIFEST_DIGEST);
  assert.equal(verified.platform, "linux/amd64");
});

test("build metadata rejects digest mismatch and foreign tag", () => {
  const bad = buildkitMetadata(BUILD_METADATA.imageTag);
  bad["containerimage.descriptor"].digest = `sha256:${"e".repeat(64)}`;
  assert.throws(
    () => verifyBuildMetadata(bad, BUILD_METADATA.imageTag),
    /ARTIFACT_MANIFEST_MISMATCH/,
  );
  assert.throws(
    () => verifyBuildMetadata(buildkitMetadata("other:tag"), BUILD_METADATA.imageTag),
    /ARTIFACT_IMAGE_NAME_MISMATCH/,
  );
});

// Actual worker tag format (apps/worker image-artifact.ts):
// cloudpilot/project-<uuid>:<commit40>-<uuid>-<attempt>
const WORKER_IMAGE_TAG =
  "cloudpilot/project-11111111-2222-4333-8444-555555555555:" +
  `${"f".repeat(40)}-66666666-7777-4888-8999-000000000000-3`;

test("build metadata accepts canonical namespaced worker tag", () => {
  const verified = verifyBuildMetadata(
    buildkitMetadata(WORKER_IMAGE_TAG),
    WORKER_IMAGE_TAG,
  );
  assert.equal(verified.imageName, WORKER_IMAGE_TAG);
});

test("build metadata accepts docker.io-normalized namespaced name", () => {
  const raw = buildkitMetadata(WORKER_IMAGE_TAG);
  raw["image.name"] = `docker.io/${WORKER_IMAGE_TAG}`;
  const verified = verifyBuildMetadata(raw, WORKER_IMAGE_TAG);
  assert.equal(verified.imageName, `docker.io/${WORKER_IMAGE_TAG}`);
});

test("build metadata rejects namespace and registry substitutions", () => {
  for (const foreign of [
    `docker.io/library/${WORKER_IMAGE_TAG}`,
    `evil.example.com/${WORKER_IMAGE_TAG}`,
    WORKER_IMAGE_TAG.replace("project-11111111", "project-99999999"),
    WORKER_IMAGE_TAG.slice(0, -1) + "9",
    "cloudpilot/project-11111111-2222-4333-8444-555555555555",
  ]) {
    assert.throws(
      () => verifyBuildMetadata(buildkitMetadata(foreign), WORKER_IMAGE_TAG),
      /ARTIFACT_IMAGE_NAME_MISMATCH/,
      foreign,
    );
  }
});

// ==================================================
// Artifact verifier / importer input validation
// ==================================================

test("artifact verifier rejects relative paths and bad timeouts", async () => {
  await assert.rejects(
    verifyArtifact({
      archivePath: "relative/image.tar",
      metadataPath: "/abs/meta.json",
      verifierPath: "/abs/verify.py",
      imageTag: "t:1",
    }),
    /INVALID_ARTIFACT_PATH/,
  );
  await assert.rejects(
    verifyArtifact({
      archivePath: "/abs/image.tar",
      metadataPath: "/abs/meta.json",
      verifierPath: "/abs/verify.py",
      imageTag: "t:1",
      timeoutMs: 0,
    }),
    /INVALID_VERIFICATION_TIMEOUT/,
  );
});

test("artifact importer rejects invalid tags, paths and timeouts", async () => {
  const docker = new FakeDocker();
  const base = {
    archivePath: "/abs/image.tar",
    metadataPath: "/abs/meta.json",
    verifierPath: "/abs/verify.py",
    imageTag: "cloudpilot/project-1:abc-1-1",
  };
  await assert.rejects(
    importVerifiedArtifact(docker as never, { ...base, imageTag: "BAD TAG!" }),
    /INVALID_IMPORT_TAG/,
  );
  await assert.rejects(
    importVerifiedArtifact(docker as never, { ...base, archivePath: "rel.tar" }),
    /INVALID_ARCHIVE_PATH/,
  );
  await assert.rejects(
    importVerifiedArtifact(docker as never, { ...base, timeoutMs: 999_999 }),
    /INVALID_IMPORT_TIMEOUT/,
  );
});

// ==================================================
// Network ownership
// ==================================================

test("network create verifies backend ownership labels", async () => {
  const { env, docker } = fixture();
  docker.networks.clear();

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/networks/${NETWORK_NAME}`, {
      method: "PUT",
      headers: { ...auth(RUNTIME_TOKEN), "content-type": "application/json" },
      body: JSON.stringify({ labels: { ...NETWORK_LABELS, "cloudpilot.backend": "evil" } }),
    });
    // Caller tried to spoof the backend label — the
    // backend's own value must win and verification passes.
    assert.equal(res.status, 201);
    const net = docker.networks.get(NETWORK_NAME)!;
    assert.equal(net.Labels["cloudpilot.backend"], "test-backend");
    assert.equal(net.Labels["cloudpilot.managed"], "true");
  });
});

test("network PUT is idempotent for owned networks", async () => {
  const { env, docker } = fixture();
  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/networks/${NETWORK_NAME}`, {
      method: "PUT",
      headers: { ...auth(RUNTIME_TOKEN), "content-type": "application/json" },
      body: JSON.stringify({ labels: NETWORK_LABELS }),
    });
    assert.equal(res.status, 200);
  });
});

test("container create rejects foreign network", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(MANAGED_ID, ["cp/test/app:attempt-1"]);
  const foreign = docker.addNetwork(NETWORK_NAME, false);
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: [] }]);

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/containers`, {
      method: "POST",
      headers: { ...auth(RUNTIME_TOKEN), "content-type": "application/json" },
      body: JSON.stringify(createContainerBody()),
    });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, "network_ownership_conflict");
    assert.equal(docker.createdContainers.length, 0);
    assert.equal(docker.networks.get(NETWORK_NAME), foreign);
  });
});

test("network create rejects malformed names and mismatched prefixes or projects", async () => {
  const { env, docker } = fixture();
  await withServer(env, docker, async (base) => {
    for (const name of ["cloudpilot-net-typo", `cp-tenant-net-${PROJECT_ID}`, `cloudpilot-net-${OTHER_PROJECT_ID}`]) {
      const res = await fetch(`${base}/v1/networks/${name}`, {
        method: "PUT",
        headers: { ...auth(RUNTIME_TOKEN), "content-type": "application/json" },
        body: JSON.stringify({ labels: NETWORK_LABELS }),
      });
      assert.equal(res.status, 400);
      await res.body?.cancel();
    }
    assert.equal(docker.networks.size, 1);
  });
});

test("a conflicting workspace cannot reuse, attach to, or delete an owned network", async () => {
  const { env, docker } = fixture();
  const original = docker.networks.get(NETWORK_NAME);
  const labels = { ...NETWORK_LABELS, "cloudpilot.workspaceId": OTHER_WORKSPACE_ID };
  await withServer(env, docker, async (base) => {
    for (const [method, path, body, status] of [
      ["PUT", `/v1/networks/${NETWORK_NAME}`, { labels }, 409],
      ["POST", "/v1/containers", createContainerBody({ labels }), 409],
      ["DELETE", `/v1/networks/${NETWORK_NAME}`, undefined, 404],
    ] as const) {
      const res = await fetch(base + path, {
        method,
        headers: { ...auth(RUNTIME_TOKEN), "content-type": "application/json" },
        body: body && JSON.stringify(body),
      });
      assert.equal(res.status, status);
      await res.body?.cancel();
    }
    assert.equal(docker.networks.get(NETWORK_NAME), original);
    assert.equal(docker.createdContainers.length, 0);
  });
});

// ==================================================
// Container lifecycle ownership
// ==================================================

test("container lifecycle rejects foreign containers", async () => {
  const { env, docker } = fixture();
  docker.containers.push({
    Id: "foreign-ctr",
    ImageID: FOREIGN_ID,
    Name: "foreign",
    Labels: {},
  });

  await withServer(env, docker, async (base) => {
    for (const [method, path, expected] of [
      ["POST", "/v1/containers/foreign-ctr/start", 404],
      ["POST", "/v1/containers/foreign-ctr/stop", 404],
      ["DELETE", "/v1/containers/foreign-ctr", 404],
      ["GET", "/v1/containers/foreign-ctr/labels", 404],
      // GET inspect reports exists:false rather than 404.
      ["GET", "/v1/containers/foreign-ctr", 200],
    ] as const) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: auth(RUNTIME_TOKEN),
      });
      assert.equal(res.status, expected, `${method} ${path}`);
      if (expected === 200) {
        const body = (await res.json()) as { exists: boolean };
        assert.equal(body.exists, false);
      }
    }
  });
});

test("container lifecycle accepts backend-owned containers", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.addImage(MANAGED_ID, ["cp/test/app:attempt-1"]);
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: [] }]);
  docker.containers.push({
    Id: "owned-ctr",
    ImageID: MANAGED_ID,
    Name: "owned",
    Labels: { "cloudpilot.managed": "true", "cloudpilot.backend": "test-backend" },
  });

  await withServer(env, docker, async (base) => {
    const res = await fetch(`${base}/v1/containers/owned-ctr`, {
      headers: auth(RUNTIME_TOKEN),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { exists: boolean; containerId: string };
    assert.equal(body.exists, true);
    assert.equal(body.containerId, "owned-ctr");

    const del = await fetch(`${base}/v1/containers/owned-ctr`, {
      method: "DELETE",
      headers: auth(RUNTIME_TOKEN),
    });
    assert.equal(del.status, 204);
  });
});


test("boot start authenticates generation, managed image, tenant network and sandbox before idempotent Docker dispatch", async () => {
  const { env, docker, stateRoot } = fixture();
  env.DEDICATED_HOST = env.EGRESS_RESTRICTED = true;
  env.HOST_BIND_ADDRESS = "10.0.0.10";
  const id = "d".repeat(64);
  const startup = "2026-12-18T10:00:00Z";
  const finished = "2026-12-18T11:00:03Z";
  const newStartup = "2026-12-19T10:00:02Z";
  const networkId = docker.networks.get(NETWORK_NAME)!.Id;
  const labels = { ...NETWORK_LABELS, "cloudpilot.managed": "true", "cloudpilot.backend": env.BACKEND_ID,
    "cloudpilot.image-id": MANAGED_ID, "cloudpilot.deploymentId": OTHER_PROJECT_ID,
    "cloudpilot.runtimeInstanceId": OTHER_WORKSPACE_ID, "cloudpilot.attempt": "1" };
  const marker = { generation: "new", stopping: false as const, startedAt: "2026-12-19T10:00:00Z",
    previousStop: { generation: "old", at: "2026-12-18T11:00:00Z", containers: { [id]: startup } } };
  seedRegistry(stateRoot, [{ id: MANAGED_ID, tags: [] }]);
  docker.addImage(MANAGED_ID);
  const config = { Runtime: "runsc", NetworkMode: networkId, ReadonlyRootfs: true, Privileged: false,
    IpcMode: "private", CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges:true"], NanoCpus: 1000000000,
    Memory: 128 * 1024 * 1024, MemorySwap: 128 * 1024 * 1024, PidsLimit: 64, RestartPolicy: { Name: "no" },
    PortBindings: { "8080/tcp": [{ HostIp: env.HOST_BIND_ADDRESS, HostPort: "" }] },
    Mounts: [{ Type: "bind", Source: "/etc/cloudpilot/runtime/resolv.conf", Target: "/etc/resolv.conf", ReadOnly: true }] };
  const inspection = { Image: MANAGED_ID, State: { Status: "exited", Running: false, StartedAt: startup, FinishedAt: finished },
    Config: { Image: MANAGED_ID, Labels: labels, User: "1000:1000" }, HostConfig: config,
    NetworkSettings: { Networks: { [NETWORK_NAME]: { NetworkID: networkId } }, Ports: {} as Record<string, Array<{ HostIp: string; HostPort: string }>> } };
  docker.containers.push({ Id: id, ImageID: MANAGED_ID, Name: "boot-app", Labels: labels, inspection });
  let starts = 0;
  const request = docker.request.bind(docker);
  docker.request = async (method, path, options) => {
    if (method === "POST" && path === `/containers/${id}/start`) {
      starts++;
      inspection.State = { Status: "running", Running: true, StartedAt: newStartup, FinishedAt: finished };
      inspection.NetworkSettings.Ports = { "8080/tcp": [{ HostIp: env.HOST_BIND_ADDRESS, HostPort: "32769" }] };
    }
    return request(method, path, options);
  };
  const input = { generation: "new", sourceGeneration: "old", sourceStartedAt: startup,
    imageId: MANAGED_ID, labels, networkName: NETWORK_NAME, containerPort: 8080, bindHost: env.HOST_BIND_ADDRESS };
  await withServer(env, docker, async base => {
    const path = `${base}/v1/containers/${id}/boot-start`;
    const start = (body = input, token = RUNTIME_TOKEN) => fetch(path, { method: "POST", headers: { ...auth(token), "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await start(input, BUILD_TOKEN)).status, 401);
    assert.equal((await start({ ...input, generation: "stale" })).status, 409);
    assert.equal((await start({ ...input, labels: { ...labels, "cloudpilot.workspaceId": OTHER_WORKSPACE_ID } })).status, 409);
    config.Privileged = true;
    assert.equal((await start()).status, 409);
    config.Privileged = false;
    docker.images.delete(MANAGED_ID);
    assert.equal((await start()).status, 409);
    docker.addImage(MANAGED_ID);
    inspection.State.FinishedAt = "2026-12-18T10:59:59Z";
    assert.equal((await start()).status, 409);
    inspection.State.FinishedAt = finished;
    assert.equal(starts, 0);
    assert.equal((await start()).status, 204);
    assert.equal((await start()).status, 204);
    assert.equal(starts, 1);
    const observed = await fetch(`${base}/v1/containers/${id}/boot-evidence`, { headers: auth(RUNTIME_TOKEN) });
    assert.equal(observed.status, 200);
    const data = await observed.json();
    assert.equal(data.hostPort, 32769);
    assert.equal(data.dockerStartedAt, newStartup);
    // A later application crash cannot replay the old startup operation.
    inspection.State = { Status: "exited", Running: false, StartedAt: newStartup, FinishedAt: "2026-12-19T10:01:00Z" };
    assert.equal((await start()).status, 409);
    assert.equal(starts, 1);
  }, undefined, async () => marker);
});
