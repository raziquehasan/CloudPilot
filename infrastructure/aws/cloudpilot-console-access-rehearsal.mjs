import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Agent } from "node:https";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const require = createRequire(join(process.argv[2], "apps/web/package.json"));
const { io } = require("socket.io-client");
const fixture = JSON.parse(readFileSync(0, "utf8"));
const agent = new Agent({
  ca: readFileSync("/etc/letsencrypt/live/getcloudpilot.in/fullchain.pem"),
  lookup: (_host, options, callback) => {
    if (options.all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
    else callback(null, "127.0.0.1", 4);
  },
});
function connect(cookie) {
  const client = io("https://getcloudpilot.in", {
    transports: ["websocket"], reconnection: false, timeout: 5000, forceNew: true,
    agent, extraHeaders: { Origin: "https://getcloudpilot.in", ...(cookie ? { Cookie: cookie } : {}) },
  });
  const result = new Promise((resolve) => {
    client.once("connect", () => resolve(true));
    client.once("connect_error", () => resolve(false));
  });
  return { client, result };
}

const anonymous = connect();
try {
  assert.equal(await anonymous.result, false);
} finally {
  anonymous.client.disconnect();
}
const signedIn = connect(fixture.cookie);
try {
  assert.equal(await signedIn.result, true);
  const subscribe = (projectId, deploymentId) => signedIn.client.timeout(5000).emitWithAck(
    "deployment:logs:subscribe", { projectId, deploymentId },
  );
  assert.equal((await subscribe(fixture.own, fixture.deployment)).ok, true);
  assert.equal((await subscribe(fixture.foreign, fixture.otherDeployment)).ok, false);
  const patternCount = execFileSync("redis-cli", ["-h", "127.0.0.1", "-p", "56379", "--user", "fixture_admin", "PUBSUB", "NUMPAT"], {
    env: { ...process.env, REDISCLI_AUTH: "fixture-redis-admin" }, encoding: "utf8",
  });
  assert.ok(Number(patternCount.trim()) >= 1, "Gateway deployment-log pattern subscription missing");
  assert.match(fixture.deployment, /^[a-f0-9-]{36}$/);
  const live = new Promise((resolve, reject) => {
    const seen = new Set();
    const timeout = setTimeout(() => reject(new Error("Live deployment log notification timed out")), 12000);
    signedIn.client.on("deployment:logs:batch", (batch) => {
      if (batch.deploymentId !== fixture.deployment) return;
      for (const entry of batch.entries) {
        if (entry.message === "fixture-build-log" || entry.message === "fixture-runtime-log") seen.add(entry.message);
      }
      if (seen.size === 2) {
        clearTimeout(timeout);
        resolve();
      }
    });
  });
  execFileSync("psql", ["-XwqAt", "-h", "127.0.0.1", "-p", "55432", "-U", "postgres", "-d", "fixture", "-v", "ON_ERROR_STOP=1"], {
    env: { ...process.env, PGPASSWORD: "fixture-admin" },
    input: `BEGIN;
      INSERT INTO deployment_log_entries ("workspaceId","projectId","deploymentId",source,stream,level,message,sequence,"eventTimestamp")
      SELECT "workspaceId","projectId",id,'BUILD','STDOUT','INFO','fixture-build-log',1,now() FROM deployments WHERE id='${fixture.deployment}';
      INSERT INTO deployment_log_entries ("workspaceId","projectId","deploymentId",source,stream,level,message,sequence,"eventTimestamp")
      SELECT "workspaceId","projectId",id,'RUNTIME','STDOUT','INFO','fixture-runtime-log',2,now() FROM deployments WHERE id='${fixture.deployment}';
      INSERT INTO deployment_log_sequences ("workspaceId","deploymentId",value)
      SELECT "workspaceId",id,2 FROM deployments WHERE id='${fixture.deployment}';
      INSERT INTO deployment_log_notification_outbox ("workspaceId","projectId","deploymentId","fromSequence","toSequence")
      SELECT "workspaceId","projectId",id,1,2 FROM deployments WHERE id='${fixture.deployment}';
      COMMIT;`,
  });
  await live;
  console.log("PASS authenticated public WebSocket, committed build/runtime log delivery and cross-tenant subscription refusal");
} finally {
  signedIn.client.disconnect();
  agent.destroy();
}
