import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";

const exec = promisify(execFile);
const require = createRequire(import.meta.url);
const tailwindRequire = createRequire(require.resolve("@tailwindcss/turbopack"));
const { compile } = tailwindRequire("@tailwindcss/node");
const { Scanner } = tailwindRequire("@tailwindcss/oxide");
const web = fileURLToPath(new URL("../", import.meta.url));
const binary = process.env.AGENT_BROWSER_BIN ?? "agent-browser";

const workspace = { id: "149c7f36-f110-4a34-92a2-5417a2d79628", name: "Engineering", slug: "engineering", role: "OWNER" };
const canonicalUrl = "https://github.com/demo-org/telemetry-dashboard";
const latest = "1".repeat(40);
const earlier = "2".repeat(40);

function json(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
}

async function body(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

test("both import sources preserve state and public import pins the validated commit", { timeout: 150_000 }, async (t) => {
  const bundle = await build({
    absWorkingDir: web, entryPoints: [join(web, "test/public-repository-import.browser-fixture.tsx")], bundle: true,
    write: false, platform: "browser", jsx: "automatic",
    define: {
      "process.env": "{}",
      "process.env.NODE_ENV": '"production"',
      "process.env.NEXT_PUBLIC_API_URL": "window.location.origin",
      "process.env.NEXT_PUBLIC_EDGE": '"false"',
    },
  });
  const base = join(web, "app");
  const compiler = await compile(await readFile(join(base, "globals.css"), "utf8"), { base, onDependency() {} });
  const scanner = new Scanner({ sources: [{ base: web, pattern: "{app,components}/**/*.{ts,tsx}", negated: false }] });
  const css = compiler.build(scanner.scan());

  const importRequests = [];
  const validationRequests = [];
  let releaseValidation;
  let releaseImport;
  const pendingValidation = new Promise((resolve) => { releaseValidation = resolve; });
  const pendingImport = new Promise((resolve) => { releaseImport = resolve; });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const send = (data) => json(res, 200, { success: true, data });
    switch (url.pathname) {
      case "/fixture.js":
        res.writeHead(200, { "content-type": "text/javascript" }).end(bundle.outputFiles[0].contents);
        break;
      case "/fixture.css":
        res.writeHead(200, { "content-type": "text/css" }).end(css);
        break;
      case "/api/v1/auth/me":
        send({ id: "fixture-user", name: "Engineering Admin", email: "fixture@example.test", imageUrl: null });
        break;
      case "/api/v1/workspaces":
        send({ workspaces: [workspace], activeWorkspaceId: workspace.id });
        break;
      case "/api/v1/github/installations":
        send([{ id: "23", accountId: "56", accountLogin: "workspace-org", accountType: "Organization", repositorySelection: "SELECTED", status: "ACTIVE", canAccess: true }]);
        break;
      case "/api/v1/github/installations/23/repositories":
        send([{ id: 70, name: "workspace-repo", fullName: "workspace-org/workspace-repo", private: true, language: "TypeScript", defaultBranch: "main", imported: false }]);
        break;
      case "/api/v1/github/installations/23/repositories/70/branches":
        send([{ name: "main", protected: true, commitSha: latest }]);
        break;
      case "/api/v1/github/public/validate": {
        const input = await body(req);
        validationRequests.push(input);
        if (!input.url.startsWith(canonicalUrl)) {
          await pendingValidation;
          json(res, 400, { success: false, error: { code: "INVALID_REPOSITORY_URL", message: "Enter a supported GitHub repository URL." } });
          break;
        }
        const branch = input.branch ?? "main";
        send({
          repository: { id: "823", fullName: "demo-org/telemetry-dashboard", canonicalUrl, defaultBranch: "main", visibility: "public", archived: false, language: "TypeScript" },
          branches: [{ name: "main", sha: latest }, { name: "release", sha: latest }],
          hasMoreBranches: false,
          commits: [{ sha: latest, message: "Update chart labels" }, { sha: earlier, message: "Add metrics panel" }],
          branch,
          commitSha: input.commit ?? latest,
          framework: "Next.js",
          deploymentAllowed: false,
        });
        break;
      }
      case "/api/v1/github/public/import":
        importRequests.push({ input: await body(req), csrf: req.headers["x-csrf-token"] });
        await pendingImport;
        json(res, 201, { success: true, data: { id: "imported", name: "Telemetry Dashboard", slug: "telemetry-dashboard" } });
        break;
      case "/api/v1/projects":
        send([]);
        break;
      default:
        if (url.pathname.startsWith("/api/")) {
          json(res, 404, { success: false, error: { message: "Fixture endpoint unavailable." } });
          break;
        }
        res.writeHead(200, {
          "content-type": "text/html",
          "set-cookie": `cloudpilot_csrf=${"a".repeat(43)}; Path=/; SameSite=Lax`,
        }).end('<!doctype html><html class="dark" style="--font-geist-sans: system-ui; --font-geist-mono: monospace"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/fixture.css"><div id="fixture"></div><script src="/fixture.js"></script></html>');
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => { server.close(); server.closeAllConnections(); });

  const session = `cp-import-${randomUUID().slice(0, 8)}`;
  const browser = async (...args) => (await exec(binary, ["--session", session, ...args], { timeout: 18_000 })).stdout.trim();
  const click = (role, name) => browser("find", "role", role, "click", "--name", name, "--exact");
  const select = (field, value) => browser("select", `select[id$="-${field}"]`, value);
  t.after(() => browser("close").catch(() => {}));
  await browser("open", `http://127.0.0.1:${server.address().port}`);
  await browser("set", "viewport", "1440", "900");
  await browser("wait", "--text", "Import GitHub Repository");
  await click("button", "Import GitHub Repository");
  await browser("wait", "--text", "workspace-org/workspace-repo");
  await browser("fill", 'input[aria-label="Search repositories"]', "workspace-repo");
  await click("button", "workspace-org/workspace-repo, private");
  await browser("wait", "--text", "Project name");
  await click("tab", "Public Git Repository");

  await browser("fill", 'input[type="url"]', "https://example.invalid/owner/repo");
  await click("button", "Validate");
  await browser("wait", "--text", "Validating…");
  releaseValidation();
  await browser("wait", "--text", "Enter a supported GitHub repository URL.");
  await browser("fill", 'input[type="url"]', canonicalUrl + ".git");
  await click("button", "Validate");
  await browser("wait", "--text", "demo-org/telemetry-dashboard");
  assert.match(await browser("get", "text", '[aria-label="Repository preview"]'), /Public[\s\S]*main[\s\S]*Next\.js/);
  await browser("eval", 'window.fixtureUrlInput = document.querySelector(\'input[type="url"]\'); true');
  await select("branch", "release");
  await browser("wait", "--fn", 'document.querySelector(\'[data-state="active"] select\')?.value === "release"');
  await select("commit", earlier);
  await browser("wait", "--text", earlier.slice(0, 12));

  await click("tab", "Git Provider");
  await browser("wait", "--text", "workspace-org/workspace-repo");
  assert.equal(await browser("get", "value", 'input[aria-label="Project name"]'), "workspace-repo");
  if (process.env.CLOUDPILOT_IMPORT_SCREENSHOTS) {
    await browser("screenshot", join(process.env.CLOUDPILOT_IMPORT_SCREENSHOTS, "public-repository-provider.png"));
  }
  await click("tab", "Public Git Repository");
  assert.equal(await browser("eval", 'window.fixtureUrlInput === document.querySelector(\'input[type="url"]\')'), "true");
  assert.equal(await browser("get", "value", 'input[type="url"]'), canonicalUrl + ".git");
  await browser("fill", 'input[id$="-name"]', "Telemetry Dashboard");
  for (const [size, width, height] of [["desktop", 1440, 900], ["tablet", 768, 900], ["mobile", 375, 720]]) {
    await browser("set", "viewport", String(width), String(height));
    assert.equal(await browser("eval", `(() => {
      const dialog = document.querySelector('[role=dialog]').getBoundingClientRect();
      const card = document.querySelector('[aria-label="Repository preview"]');
      return dialog.left >= 0 && dialog.right <= innerWidth && dialog.top >= 0 &&
        dialog.bottom <= innerHeight && card.scrollWidth <= card.clientWidth + 1;
    })()`), "true", `The import dialog fits the ${size} viewport`);
    if (process.env.CLOUDPILOT_IMPORT_SCREENSHOTS) {
      await browser("screenshot", join(process.env.CLOUDPILOT_IMPORT_SCREENSHOTS, `public-repository-${size}.png`));
    }
  }
  await browser("scrollintoview", 'input[id$="-name"]');
  if (process.env.CLOUDPILOT_IMPORT_SCREENSHOTS) {
    await browser("screenshot", join(process.env.CLOUDPILOT_IMPORT_SCREENSHOTS, "public-repository-mobile-details.png"));
  }
  await browser("eval", `(() => {
    const submit = [...document.querySelectorAll('button[type=submit]')].find(button => button.textContent === 'Import project');
    submit.form.requestSubmit(); submit.form.requestSubmit();
  })()`);
  await browser("wait", "--text", "Importing…");
  releaseImport();
  await browser("wait", "--text", "demo-org/telemetry-dashboard imported as Telemetry Dashboard.");
  assert.deepEqual(importRequests, [{
    csrf: "a".repeat(43),
    input: { url: canonicalUrl, repositoryId: "823", workspaceId: workspace.id, branch: "release", commit: earlier, projectName: "Telemetry Dashboard" },
  }]);
  assert.equal(validationRequests.length, 4);
});
