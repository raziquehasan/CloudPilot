import assert from "node:assert/strict";
import { test } from "node:test";

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { detectFramework } from "../src/detection/framework-detector.ts";
import {
  BuildPlanError,
  generateBuildPlan,
  writeGeneratedBuildPlan,
} from "../src/detection/build-config-generator.ts";

const PORT = 3000;

async function fixtureDir(
  files: Record<string, string>,
): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "cp-plan-"));
  const { mkdir, writeFile } = await import("node:fs/promises");
  for (const [name, content] of Object.entries(files)) {
    const target = join(dir, name);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, content, "utf8");
  }
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test("generates a static site plan with nginx", async () => {
  const { dir, cleanup } = await fixtureDir({
    "index.html": "<!doctype html>",
    "app.js": "console.log(1)",
  });
  try {
    const detection = await detectFramework(dir);
    assert.equal(detection.framework, "static");

    const plan = await generateBuildPlan(detection, dir, PORT);
    assert.ok(plan);
    assert.equal(plan.applicationPort, PORT);
    assert.equal(plan.framework, "static");

    const dockerfilePath = await writeGeneratedBuildPlan(plan, dir);
    assert.equal(dockerfilePath, plan.dockerfilePath);

    const dockerfile = await readFile(
      join(dir, plan.dockerfilePath),
      "utf8",
    );
    assert.match(dockerfile, /nginx:1\.27-alpine/);
    assert.match(dockerfile, new RegExp(`EXPOSE ${PORT}`));
    assert.ok(plan.files[`${".cloudpilot"}/nginx.conf`]);
  } finally {
    await cleanup();
  }
});

test("generates a Vite SPA plan with build and nginx fallback", async () => {
  const { dir, cleanup } = await fixtureDir({
    "package.json": JSON.stringify({
      scripts: { build: "vite build" },
      dependencies: { vite: "^5.0.0", react: "^18.0.0" },
    }),
    "package-lock.json": "{}",
  });
  try {
    const detection = await detectFramework(dir);
    assert.equal(detection.framework, "vite");

    const plan = await generateBuildPlan(detection, dir, PORT);
    assert.ok(plan);
    assert.equal(plan.framework, "vite");

    const dockerfile = plan.files[plan.dockerfilePath]!;
    assert.match(dockerfile, /npm ci/);
    assert.match(dockerfile, /npm run build/);
    assert.match(dockerfile, /nginx:1\.27-alpine/);
    const nginxConf = plan.files[".cloudpilot/nginx.conf"];
    assert.ok(nginxConf);
    assert.match(nginxConf, /index\.html/);
  } finally {
    await cleanup();
  }
});

test("generates an Express plan using the declared start script", async () => {
  const { dir, cleanup } = await fixtureDir({
    "package.json": JSON.stringify({
      scripts: { start: "node server.js" },
      dependencies: { express: "^4.0.0" },
    }),
  });
  try {
    const detection = await detectFramework(dir);
    assert.equal(detection.framework, "express");

    const plan = await generateBuildPlan(detection, dir, PORT);
    assert.ok(plan);
    const dockerfile = plan.files[plan.dockerfilePath]!;
    assert.match(dockerfile, /npm install/);
    assert.match(dockerfile, /\["npm","run","start"\]/);
    assert.match(dockerfile, /USER node/);
  } finally {
    await cleanup();
  }
});

test("returns null for frameworks without a verified plan", async () => {
  const { dir, cleanup } = await fixtureDir({
    "Dockerfile": "FROM node:22-alpine\n",
  });
  try {
    const detection = await detectFramework(dir);
    assert.equal(detection.framework, "dockerfile");
    const plan = await generateBuildPlan(detection, dir, PORT);
    assert.equal(plan, null);
  } finally {
    await cleanup();
  }
});

test("returns null for node projects without a start script", async () => {
  const { dir, cleanup } = await fixtureDir({
    "package.json": JSON.stringify({
      dependencies: { lodash: "^4.0.0" },
    }),
  });
  try {
    const detection = await detectFramework(dir);
    const plan = await generateBuildPlan(detection, dir, PORT);
    assert.equal(plan, null);
  } finally {
    await cleanup();
  }
});

test("rejects unsafe generated paths", async () => {
  const { dir, cleanup } = await fixtureDir({});
  try {
    await assert.rejects(
      writeGeneratedBuildPlan(
        {
          framework: "static",
          applicationPort: PORT,
          dockerfilePath: "x",
          notes: [],
          files: { "../escape": "bad" },
        },
        dir,
      ),
      (error: unknown) =>
        error instanceof BuildPlanError &&
        error.code === "AMBIGUOUS_APPLICATION",
    );
  } finally {
    await cleanup();
  }
});

test("generates an nginx plan for Next.js static export", async () => {
  const { dir, cleanup } = await fixtureDir({
    "package.json": JSON.stringify({
      scripts: { build: "next build", start: "next start" },
      dependencies: { next: "^15.0.0", react: "^19.0.0" },
    }),
    "next.config.js": "module.exports={output:'export'}",
    "package-lock.json": "{}",
  });
  try {
    const detection = await detectFramework(dir);
    assert.equal(detection.framework, "nextjs");
    assert.equal(detection.nextStaticExport, true);

    const plan = await generateBuildPlan(detection, dir, PORT);
    assert.ok(plan);
    const dockerfile = plan.files[plan.dockerfilePath]!;
    assert.match(dockerfile, /nginx:1\.27-alpine/);
    assert.match(dockerfile, /\/app\/out/);
    assert.doesNotMatch(dockerfile, /next start/);
  } finally {
    await cleanup();
  }
});
