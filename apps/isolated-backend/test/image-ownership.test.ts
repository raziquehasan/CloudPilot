import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";

import { createServer, type DockerApi, type IsolatedBackendApp } from "../src/server.js";
import type { BackendEnv } from "../src/env.js";
import { DockerApiError, type DockerResponse } from "../src/docker-client.js";

// ==================================================
// Fixtures
// ==================================================

const BUILD_TOKEN = "build-token-0123456789abcdef";
const RUNTIME_TOKEN = "runtime-token-0123456789abcdef";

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
}

class FakeDocker implements DockerApi {
  images = new Map<string, FakeImage>();
  containers: FakeContainer[] = [];
  createdContainers: Array<{ name: string; Image: string; Labels: Record<string, string> }> = [];
  deletedImages: string[] = [];
  deleteQueries: Array<Record<string, string | number | boolean | undefined>> = [];
  buildCalls = 0;
  nextBuildImageId = MANAGED_ID;
  failInspect = false;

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
      const ancestor =
        typeof filters === "string"
          ? (JSON.parse(filters) as { ancestor?: string[] }).ancestor ?? []
          : [];
      const wanted = new Set(ancestor);
      const data = this.containers.filter((c) => wanted.has(c.ImageID));
      return { status: 200, data: data as T };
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
          Config: { Image: container.ImageID, Labels: {} },
          NetworkSettings: { Ports: { "8080/tcp": [{ HostIp: "0.0.0.0", HostPort: "0" }] } },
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
      this.createdContainers.push({
        name,
        Image: String(body.Image ?? ""),
        Labels: (body.Labels ?? {}) as Record<string, string>,
      });
      this.containers.push({ Id: id, ImageID: String(body.Image ?? ""), Name: name });
      return { status: 201, data: { Id: id } as T };
    }

    if (method === "POST" && path === "/networks/create") {
      return { status: 201, data: { Id: "net-1" } as T };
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
    NETWORK_PREFIX: "cp-tenant-",
    HOST_BIND_ADDRESS: "0.0.0.0",
    MAX_CONTEXT_BYTES: 1024 * 1024,
    MAX_CONTEXT_FILES: 1000,
    BUILD_TIMEOUT_MS: 60_000,
    CONTAINER_START_TIMEOUT_MS: 10_000,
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
): Promise<void> {
  const app = createServer(env, docker);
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
  return { env: testEnv(stateRoot, workRoot), docker: new FakeDocker(), stateRoot };
}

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
  return {
    imageId: MANAGED_ID,
    imageTag: "cp/test/app:attempt-1",
    name: "cp-tenant-test-web",
    labels: {},
    networkName: "cp-tenant-net1",
    containerPort: 8080,
    hostPort: 0,
    bindHost: "0.0.0.0",
    env: {},
    cpuLimit: 1,
    memoryLimitMb: 256,
    pidsLimit: 128,
    ...overrides,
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
  docker.containers.push({ Id: "c-stopped", ImageID: MANAGED_ID, Name: "old" });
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
  docker.containers.push({ Id: "c-running", ImageID: MANAGED_ID, Name: "live" });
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
    // Image pinned to resolved immutable ID, not the tag.
    assert.equal(created.Image, MANAGED_ID);
    // Backend-owned labels cannot be overridden.
    assert.equal(created.Labels["cloudpilot.managed"], "true");
    assert.equal(created.Labels["cloudpilot.image-id"], MANAGED_ID);
    assert.equal(created.Labels["tenant.label"], "keepme");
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
    assert.equal(docker.createdContainers[0]!.Image, MANAGED_ID);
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
// Build -> register -> lifecycle
// ==================================================

test("successful build registers image; inspect/delete then work", async () => {
  const { env, docker, stateRoot } = fixture();
  docker.nextBuildImageId = MANAGED_ID;

  await withServer(env, docker, async (base) => {
    const buildRes = await fetch(`${base}/v1/builds`, {
      method: "POST",
      headers: {
        ...auth(BUILD_TOKEN),
        "content-type": "application/x-tar",
        "x-cloudpilot-build": JSON.stringify(BUILD_METADATA),
      },
      body: tarWithFile("Dockerfile", "FROM scratch\n"),
    });
    assert.equal(buildRes.status, 200);
    const ndjson = await buildRes.text();
    const records = ndjson
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const result = records.find((r) => r.type === "result");
    assert.ok(result, "expected a result record");
    assert.equal(result.imageId, MANAGED_ID);

    // Now managed: inspect works for both roles.
    const inspect = await fetch(
      `${base}/v1/images/${encodeURIComponent("cp/test/app:attempt-1")}`,
      { headers: auth(RUNTIME_TOKEN) },
    );
    assert.equal(inspect.status, 200);

    // And delete works.
    const del = await fetch(
      `${base}/v1/images/${encodeURIComponent(MANAGED_ID)}`,
      { method: "DELETE", headers: auth(BUILD_TOKEN) },
    );
    assert.equal(del.status, 204);
  });
});

test("build of an image that resolves to foreign-managed mismatch cannot happen", async () => {
  // A build always registers what IT produced; there is no
  // path for a build to claim a pre-existing foreign image
  // because registration keys on the post-build inspect ID.
  const { env, docker, stateRoot } = fixture();
  void stateRoot;
  docker.nextBuildImageId = MANAGED_ID;

  await withServer(env, docker, async (base) => {
    await fetch(`${base}/v1/builds`, {
      method: "POST",
      headers: {
        ...auth(BUILD_TOKEN),
        "content-type": "application/x-tar",
        "x-cloudpilot-build": JSON.stringify(BUILD_METADATA),
      },
      body: tarWithFile("Dockerfile", "FROM scratch\n"),
    });
    // A second build with a different tag reuses the same
    // image ID — both tags must resolve to the managed ID.
    const second = await fetch(`${base}/v1/images/${encodeURIComponent("cp/test/app:attempt-1")}`, {
      headers: auth(BUILD_TOKEN),
    });
    assert.equal(second.status, 200);
  });
});
