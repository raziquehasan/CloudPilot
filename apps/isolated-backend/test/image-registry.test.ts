import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ImageRegistry } from "../src/image-registry.js";

const A = "sha256:" + "a".repeat(64);
const B = "sha256:" + "b".repeat(64);
const C = "sha256:" + "c".repeat(64);
const format = "cloudpilot-image-registry-v1";
const image = (imageId: string, tags: string[]) => ({ imageId, tags, createdAt: "2026-01-01T00:00:00Z" });

function directory(t: TestContext): string {
  const root = fs.mkdtempSync(join(tmpdir(), "cloudpilot-image-registry-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("late corruption never publishes ownership, including when quarantine fails", t => {
  for (const failQuarantine of [false, true]) {
    const root = directory(t);
    const file = join(root, "images.json");
    fs.writeFileSync(file, JSON.stringify({ format, images: {
      [A]: image(A, ["fixture:owned"]), [B]: image(B, [""]), [C]: image(C, []),
    } }));
    const mock = failQuarantine ? t.mock.method(fs, "renameSync", () => { throw new Error("read-only"); }) : null;
    syncBuiltinESMExports();
    try {
      const registry = new ImageRegistry(root);
      assert.equal(registry.isManaged(A), false);
      assert.equal(registry.isManaged(B), false);
      assert.equal(registry.isManaged(C), false);
      assert.deepEqual(registry.tagsFor(A), []);
      assert.equal(fs.existsSync(file), failQuarantine);
    } finally {
      mock?.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test("failed writes leave the prior file intact, clean temporary files and allow a retry", async t => {
  const root = directory(t);
  const registry = new ImageRegistry(root);
  registry.register(A, "fixture:a");
  await registry.flush();
  const previous = fs.readFileSync(join(root, "images.json"));
  registry.register(B, "fixture:b");
  const realWrite = fs.writeFileSync;
  const write = t.mock.method(fs, "writeFileSync", (descriptor: number, data: string) => {
    realWrite(descriptor, data.slice(0, 10));
    throw new Error("fixture write failure");
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(registry.flush(), /fixture write failure/);
    assert.deepEqual(fs.readFileSync(join(root, "images.json")), previous);
    assert.deepEqual(fs.readdirSync(root), ["images.json"]);
    assert.equal(registry.isManaged(B), false);
  } finally {
    write.mock.restore();
    syncBuiltinESMExports();
  }
  await registry.flush();
  assert.equal(new ImageRegistry(root).isManaged(B), true);
});

test("failed rename rejects each flush until a retry durably writes the pending snapshot", async t => {
  const root = directory(t);
  const file = join(root, "images.json");
  const registry = new ImageRegistry(root);
  registry.register(A, "fixture:a");
  fs.mkdirSync(file);
  await assert.rejects(registry.flush());
  await assert.rejects(registry.flush());
  assert.equal(registry.isManaged(A), false);
  assert.deepEqual(fs.readdirSync(root), ["images.json"]);
  registry.register(B, "fixture:b");
  registry.unregister(A);
  fs.rmdirSync(file);
  await registry.flush();
  const reopened = new ImageRegistry(root);
  assert.equal(reopened.isManaged(A), false);
  assert.equal(reopened.isManaged(B), true);
});

test("directory sync failure remains pending even when the rename completed", { skip: process.platform === "win32" }, async t => {
  const root = directory(t);
  const registry = new ImageRegistry(root);
  registry.register(A, "fixture:a");
  const sync = fs.fsyncSync;
  const stub = t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (fs.fstatSync(fd).isDirectory()) throw new Error("fixture directory sync failure");
    sync(fd);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(registry.flush(), /fixture directory sync failure/);
    assert.equal(registry.isManaged(A), false);
    assert.deepEqual(fs.readdirSync(root), ["images.json"]);
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
  await registry.flush();
  assert.equal(registry.isManaged(A), true);
});

test("the tag limit rejects reassignment atomically and accepts an existing tag at capacity", async t => {
  const root = directory(t);
  const registry = new ImageRegistry(root);
  for (let i = 0; i < 64; i++) registry.register(A, `fixture:${i}`);
  registry.register(B, "fixture:move");
  await registry.flush();
  assert.throws(() => registry.register(A, "fixture:move"), /tag capacity/);
  assert.throws(() => registry.register(A, "fixture:0", "bad digest"), /invalid manifest digest/);
  assert.deepEqual(registry.tagsFor(B), ["fixture:move"]);
  registry.register(A, "fixture:0", C);
  registry.register(B, "fixture:0");
  registry.register(A, "fixture:move");
  await registry.flush();
  const reopened = new ImageRegistry(root);
  assert.equal(reopened.tagsFor(A).length, 64);
  assert.equal(reopened.tagsFor(A).includes("fixture:move"), true);
  assert.deepEqual(reopened.tagsFor(B), ["fixture:0"]);
  assert.equal(reopened.manifestDigestFor(A), C);
});

test("image capacity rejects new ownership before changing the existing tag", async t => {
  const root = directory(t);
  const images = Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => {
    const id = `sha256:${i.toString(16).padStart(64, "0")}`;
    return [id, image(id, i === 0 ? ["fixture:stable"] : [])];
  }));
  const owner = Object.keys(images)[0]!;
  const file = join(root, "images.json");
  fs.writeFileSync(file, JSON.stringify({ format, images }));
  const registry = new ImageRegistry(root);
  assert.throws(() => registry.register(A, "fixture:stable"), /registry capacity/);
  assert.deepEqual(registry.tagsFor(owner), ["fixture:stable"]);
  assert.equal(registry.isManaged(A), false);
  registry.unregister(owner);
  registry.register(A, "fixture:stable");
  await registry.flush();
  const reopened = new ImageRegistry(root);
  assert.equal(reopened.isManaged(owner), false);
  assert.deepEqual(reopened.tagsFor(A), ["fixture:stable"]);
});

test("overlapping requests persist all accepted changes in order", async t => {
  const root = directory(t);
  const registry = new ImageRegistry(root);
  await Promise.all([
    (async () => { registry.register(A, "fixture:move"); await registry.flush(); })(),
    (async () => { registry.register(B, "fixture:move"); await registry.flush(); })(),
    (async () => { registry.unregister(A); await registry.flush(); })(),
    (async () => { registry.register(C, "fixture:c"); await registry.flush(); })(),
  ]);
  const reopened = new ImageRegistry(root);
  assert.equal(reopened.isManaged(A), false);
  assert.deepEqual(reopened.tagsFor(B), ["fixture:move"]);
  assert.deepEqual(reopened.tagsFor(C), ["fixture:c"]);
});

test("the backend exits unsuccessfully when its final durability flush fails", async t => {
  const portProbe = createServer();
  await new Promise<void>((resolve, reject) => portProbe.listen(0, "127.0.0.1", resolve).once("error", reject));
  const port = (portProbe.address() as AddressInfo).port;
  await new Promise<void>(resolve => portProbe.close(() => resolve()));
  const entry = new URL("../src/index.ts", import.meta.url).href;
  const implementation = new URL("../src/image-registry.ts", import.meta.url).href;
  for (const fail of [false, true]) {
    const root = directory(t);
    const script = `
      import fs from "node:fs";
      import { ImageRegistry } from ${JSON.stringify(implementation)};
      const flush = ImageRegistry.prototype.flush;
      ImageRegistry.prototype.flush = function () {
        this.register(${JSON.stringify(A)}, "fixture:shutdown");
        if (${fail}) fs.mkdirSync(process.env.STATE_ROOT + "/images.json");
        return flush.call(this);
      };
      await import(${JSON.stringify(entry)});
      setTimeout(() => process.emit("SIGTERM", "SIGTERM"), 100);
    `;
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      env: { ...process.env, PORT: String(port), BACKEND_ID: "shutdown-fixture", STATE_ROOT: root,
        WORK_ROOT: join(root, "work"), BUILD_TOKEN: "fixture-build-token", RUNTIME_TOKEN: "fixture-runtime-token",
        LOG_LEVEL: "info" },
      encoding: "utf8", timeout: 15_000,
    });
    assert.ifError(child.error);
    assert.match(child.stdout, /Isolated backend shutting down/);
    assert.equal(child.status, fail ? 1 : 0, child.stdout + child.stderr);
    if (fail) assert.match(child.stdout, /failed to flush durable state/);
    else assert.equal(new ImageRegistry(root).isManaged(A), true);
  }
});
