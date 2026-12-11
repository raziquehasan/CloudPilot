import assert from "node:assert/strict";
import { test } from "node:test";

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { detectFramework } from "../src/detection/framework-detector.ts";

async function withFixture(
  files: Record<string, string>,
  run: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "cp-detect-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      const target = join(dir, name);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, content, "utf8");
    }
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("detects a Dockerfile-based application", async () => {
  await withFixture(
    { "Dockerfile": "FROM node:22-alpine\n" },
    async (dir) => {
      const result = await detectFramework(dir);
      assert.equal(result.framework, "dockerfile");
      assert.equal(result.dockerfilePath, "Dockerfile");
      assert.equal(result.confidence, "high");
    },
  );
});

test("detects a plain static website", async () => {
  await withFixture(
    {
      "index.html": "<!doctype html><title>quiz</title>",
      "style.css": "body{}",
      "app.js": "console.log(1)",
    },
    async (dir) => {
      const result = await detectFramework(dir);
      assert.equal(result.framework, "static");
      assert.equal(result.staticEntryFile, "index.html");
      assert.equal(result.applicationRoot, ".");
    },
  );
});

test("detects Vite from package.json dependencies", async () => {
  await withFixture(
    {
      "package.json": JSON.stringify({
        scripts: { dev: "vite", build: "vite build" },
        dependencies: { react: "^18.0.0", vite: "^5.0.0" },
      }),
      "package-lock.json": "{}",
    },
    async (dir) => {
      const result = await detectFramework(dir);
      assert.equal(result.framework, "vite");
      assert.equal(result.packageManager, "npm");
      assert.equal(result.lockfile, "package-lock.json");
    },
  );
});

test("detects Next.js ahead of React", async () => {
  await withFixture(
    {
      "package.json": JSON.stringify({
        dependencies: { next: "^15.0.0", react: "^19.0.0" },
      }),
    },
    async (dir) => {
      const result = await detectFramework(dir);
      assert.equal(result.framework, "nextjs");
    },
  );
});

test("detects Express applications", async () => {
  await withFixture(
    {
      "package.json": JSON.stringify({
        scripts: { start: "node server.js" },
        dependencies: { express: "^4.0.0" },
      }),
    },
    async (dir) => {
      const result = await detectFramework(dir);
      assert.equal(result.framework, "express");
      assert.equal(result.scripts?.start, "node server.js");
    },
  );
});

test("detects Python FastAPI applications", async () => {
  await withFixture(
    {
      "requirements.txt": "fastapi\nuvicorn\n",
      "app.py": "from fastapi import FastAPI\n",
    },
    async (dir) => {
      const result = await detectFramework(dir);
      assert.equal(result.framework, "python-fastapi");
      assert.equal(result.pythonEntryFile, "app.py");
      assert.equal(result.hasPythonRequirements, true);
    },
  );
});

test("detects Python Flask applications", async () => {
  await withFixture(
    {
      "requirements.txt": "flask\n",
      "main.py": "from flask import Flask\n",
    },
    async (dir) => {
      const result = await detectFramework(dir);
      assert.equal(result.framework, "python-flask");
    },
  );
});

test("detects monorepo subdirectory applications", async () => {
  await withFixture(
    {
      "apps/web/package.json": JSON.stringify({
        dependencies: { vite: "^5.0.0" },
        scripts: { build: "vite build" },
      }),
      "README.md": "monorepo",
    },
    async (dir) => {
      const result = await detectFramework(dir);
      assert.equal(result.framework, "vite");
      assert.equal(result.applicationRoot, "apps/web");
    },
  );
});

test("returns unknown for empty repositories", async () => {
  await withFixture(
    { "README.md": "nothing deployable" },
    async (dir) => {
      const result = await detectFramework(dir);
      assert.equal(result.framework, "unknown");
      assert.equal(result.applicationRoot, ".");
    },
  );
});

test("flags Next.js static export configuration", async () => {
  await withFixture(
    {
      "package.json": JSON.stringify({
        scripts: { build: "next build", start: "next start" },
        dependencies: { next: "^15.0.0", react: "^19.0.0" },
      }),
      "next.config.js": "module.exports={output:'export'}",
    },
    async (dir) => {
      const result = await detectFramework(dir);
      assert.equal(result.framework, "nextjs");
      assert.equal(result.nextStaticExport, true);
    },
  );
});

test("does not flag Next.js without static export", async () => {
  await withFixture(
    {
      "package.json": JSON.stringify({
        scripts: { build: "next build", start: "next start" },
        dependencies: { next: "^15.0.0", react: "^19.0.0" },
      }),
      "next.config.js": "module.exports={reactStrictMode:true}",
    },
    async (dir) => {
      const result = await detectFramework(dir);
      assert.equal(result.framework, "nextjs");
      assert.equal(result.nextStaticExport, false);
    },
  );
});
