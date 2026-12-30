import assert from "node:assert/strict";
import test from "node:test";
import {
  branchNameSchema,
  buildConfigurationSchema,
  commitShaSchema,
  repositoryPathSchema,
} from "../src/validators/project-intelligence.validator.ts";

test("branch validation accepts exact case and rejects unsafe Git refs", () => {
  assert.equal(branchNameSchema.safeParse("Feature/KeepCase").success, true);
  assert.equal(branchNameSchema.safeParse("../../main").success, false);
  assert.equal(branchNameSchema.safeParse("main?format=raw").success, false);
});

test("repository paths reject traversal and absolute paths", () => {
  assert.equal(repositoryPathSchema.safeParse("apps/web/app.tsx").success, true);
  assert.equal(repositoryPathSchema.safeParse("../.env").success, false);
  assert.equal(repositoryPathSchema.safeParse("/etc/passwd").success, false);
  assert.equal(repositoryPathSchema.safeParse("apps\\web").success, false);
});

test("commit SHA validation accepts Git hashes only", () => {
  assert.equal(commitShaSchema.safeParse("a1b2c3d").success, true);
  assert.equal(commitShaSchema.safeParse("not-a-sha").success, false);
  assert.equal(commitShaSchema.safeParse("a".repeat(41)).success, false);
});

test("build configuration validates paths, limits, and maximum PostgreSQL integer port", () => {
  const valid = buildConfigurationSchema.safeParse({ applicationPort: 65535, rootDirectory: "apps/web", packageManager: "pnpm", buildTimeoutSeconds: 3600 });
  assert.equal(valid.success, true);
  assert.equal(buildConfigurationSchema.safeParse({ applicationPort: 65536 }).success, false);
  assert.equal(buildConfigurationSchema.safeParse({ dockerfilePath: "../../Dockerfile" }).success, false);
  assert.equal(buildConfigurationSchema.safeParse({ rootDirectory: "C:outside" }).success, false);
  assert.equal(buildConfigurationSchema.safeParse({ extra: "ignored?" }).success, false);
});

test("build configuration validates health check paths", () => {
  for (const healthPath of ["/health", "/api/health", "/", null]) {
    assert.equal(buildConfigurationSchema.safeParse({ healthPath }).success, true, healthPath);
  }
  for (const healthPath of [
    "health", "//evil.example/", "http://evil.example/", "https://x.test/a",
    "/a/../b", "/a/./b", "/health?token=1", "/health#frag",
    `/${"a".repeat(300)}`, 42, {},
  ]) {
    assert.equal(buildConfigurationSchema.safeParse({ healthPath }).success, false, String(healthPath));
  }
});

test("deployment serialization never exposes a recorded Docker port as an application URL", async (t) => {
  const original = { ...process.env };
  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_URL: "postgresql://test:test@127.0.0.1:1/cloudpilot_test",
    REDIS_URL: "redis://127.0.0.1:1",
  });
  t.after(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in original)) delete process.env[key];
    }
    Object.assign(process.env, original);
  });
  const { serializeDeployment } = await import("../src/controllers/project-deployment.controller.ts");
  for (const status of ["RUNNING", "STOPPED", "FAILED"]) {
    const { runtime } = serializeDeployment({
      deploymentBuilds: [],
      runtimeInstances: [{
        id: "runtime", runtimeAttempt: 1, status, containerName: null,
        imageId: null, imageTag: null, containerPort: 8080, hostPort: 49152,
        hostBindingAddress: "127.0.0.1", cpuLimit: null, memoryLimitMb: null,
        pidsLimit: null, restartCount: 0, failureCode: null, failureMessage: null,
        startedAt: null, readyAt: null, stoppedAt: null,
      }],
    });
    assert.equal(runtime?.hostPort, 49152);
    assert.equal(runtime?.applicationUrl, null);
  }
});

test("project build timeout accepts only integer seconds from 30 to 3600 or null", () => {
  for (const timeout of [undefined, null, 30, 600, 3600]) {
    assert.ok(buildConfigurationSchema.safeParse({ buildTimeoutSeconds: timeout }).success);
  }
  for (const timeout of [0, -30, 29, 3601, 30.5, "30", NaN, Infinity]) {
    assert.equal(buildConfigurationSchema.safeParse({ buildTimeoutSeconds: timeout }).success, false);
  }
});
