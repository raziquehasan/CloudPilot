import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { createServer as http } from "node:http";
import { createServer as https } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";

const exec = promisify(execFile);
const web = fileURLToPath(new URL("../", import.meta.url));
const binary = process.env.AGENT_BROWSER_BIN ?? "agent-browser";

async function bind(server, context) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  context.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return server.address().port;
}

test("verified deployment links open over HTTPS and copy the same URL in Chromium", { timeout: 120_000 }, async t => {
  const scratch = await mkdtemp(join(tmpdir(), "cloudpilot-hosting-browser-"));
  const key = join(scratch, "fixture.key");
  const cert = join(scratch, "fixture.crt");
  t.after(() => rm(scratch, { recursive: true }));
  await exec(process.env.OPENSSL_BIN ?? "openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert]);
  const appPort = await bind(https({ key: await readFile(key), cert: await readFile(cert) }, (_req, res) => {
    res.writeHead(200, { "content-type": "text/html" }).end("<h1>Verified application fixture</h1>");
  }), t);
  const appUrl = `https://127.0.0.1:${appPort}`;
  const bundle = await build({
    absWorkingDir: web, entryPoints: ["test/application-hosting.browser-fixture.tsx"],
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
  });
  const dashboardPort = await bind(http((req, res) => {
    if (req.url === "/fixture.js") {
      res.writeHead(200, { "content-type": "text/javascript" }).end(bundle.outputFiles[0].contents);
    } else {
      res.writeHead(200, { "content-type": "text/html" }).end(
        '<!doctype html><div id="fixture"></div><script src="/fixture.js"></script>',
      );
    }
  }), t);
  const session = "cp-hosting-" + randomUUID().slice(0, 8);
  const browser = async (...args) => (await exec(binary, ["--session", session, ...args], { timeout: 15_000 })).stdout.trim();
  t.after(() => browser("close"));
  const dashboard = `http://127.0.0.1:${dashboardPort}/?url=${encodeURIComponent(appUrl)}`;
  await browser("open", dashboard + "&pending", "--ignore-https-errors");
  await browser("wait", "--text", "Verifying public HTTPS");
  const pending = await browser("eval", "[...document.querySelectorAll('button')].every(button => button.disabled) && !document.querySelector('a')");
  assert.equal(pending, "true");

  for (const [kind, label] of [["stable", "Visit Site"], ["preview", "Open Deployment"]]) {
    await browser("open", dashboard + "&kind=" + kind);
    await browser("wait", "--text", "Public HTTPS verified");
    await browser("find", "role", "button", "click", "--name", "Copy URL");
    await browser("wait", "--text", "URL copied.");
    await browser("focus", "#clipboard");
    await browser("press", "Control+v");
    assert.equal(await browser("get", "value", "#clipboard"), appUrl);
    assert.equal(await browser("get", "text", 'a[target="_blank"]'), label);
    await browser("click", 'a[target="_blank"]');
    const tabs = await browser("tab", "list");
    const appTab = tabs.split("\n").find(line => line.includes(appUrl))?.match(/\bt\d+\b/)?.[0];
    assert.ok(appTab, tabs);
    await browser("tab", appTab);
    await browser("wait", "--text", "Verified application fixture");
    await browser("tab", "close");
  }
});
