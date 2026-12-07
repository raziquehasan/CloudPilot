import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const fixture = {
  NODE_ENV: "production",
  HOST: "127.0.0.1",
  PORT: "8101",
  API_VERSION: "v1",
  API_RUNTIME_PROFILE: "primary",
  PUBLIC_EDGE_ENABLED: "true",
  CORS_ORIGIN: "https://getcloudpilot.in",
  GITHUB_CALLBACK_URL:
    "https://getcloudpilot.in/api/v1/auth/github/callback",
  GITHUB_INSTALLATION_OAUTH_CALLBACK_URL:
    "https://getcloudpilot.in/api/v1/github/installations/authorize/callback",
  AUTH_SECRET:
    "dedicated-alert-test-fixture-not-a-production-secret",
  DATABASE_URL:
    "postgresql://fixture:fixture@127.0.0.1:1/cloudpilot_ci",
  REDIS_URL: "redis://127.0.0.1:1",
  AWS_INVENTORY_ENABLED: "false",
  AWS_EC2_METADATA_DISABLED: "true",
  HEALTH_MONITORING_ENABLED: "false",
  MANUAL_RECOVERY_ENABLED: "false",
  AUTO_RECOVERY_ENABLED: "false",
  DEPLOYMENT_LOGS_ENABLED: "false",
  METRICS_ENABLED: "false",
  ALERT_API_ENABLED: "true",
  ALERT_PERSISTENCE_ENABLED: "true",
  ALERT_EVALUATION_ENABLED: "false",
  RATE_LIMIT_MAX: "1000",
  RATE_LIMIT_MAX: "1000",
  LOG_LEVEL: "silent",
  DOTENV_CONFIG_QUIET: "true",
};

const probe = `
import assert from "node:assert/strict";
import { once } from "node:events";

const { createApp } = await import("./src/app.ts");

const { redisProducerConnection } =
  await import("./src/services/queue-producer.ts");

const { prisma, disconnectDatabase } =
  await import("@cloudpilot/database");

const {
  hashSecret,
  SESSION_COOKIE,
  CSRF_COOKIE,
} = await import("./src/services/session.service.ts");

const dedicated =
  process.env.DEDICATED_ALERTS_API_ENABLED === "true";

const userId =
  "00000000-0000-4000-8000-000000000001";

const sessionId =
  "00000000-0000-4000-8000-000000000002";

const resourceId =
  "00000000-0000-4000-8000-000000000003";

const token = "primary-isolation-session-fixture";
const csrf = "primary-isolation-csrf-fixture";

assert.equal(
  SESSION_COOKIE,
  "__Host-cloudpilot_session"
);

assert.equal(
  CSRF_COOKIE,
  "__Host-cloudpilot_csrf"
);

let sessionLookups = 0;
let transactions = 0;
let server;

const originalFindUnique = prisma.session.findUnique;
const originalTransaction = prisma.$transaction;

try {
  assert.ok(
    Reflect.set(
      prisma.session,
      "findUnique",
      async ({ where }) => {
        sessionLookups++;

        if (where.tokenHash !== hashSecret(token)) {
          return null;
        }

        return {
          id: sessionId,
          userId,
          csrfHash: hashSecret(csrf),
          expiresAt: new Date(Date.now() + 300000),
          revokedAt: null,
        };
      }
    )
  );

  // Controlled sentinel: prove that authenticated legacy
  // requests reach the Alerts transaction boundary without
  // connecting to a real PostgreSQL database.
  assert.ok(
    Reflect.set(
      prisma,
      "$transaction",
      async () => {
        transactions++;
        throw new Error("private isolation fixture");
      }
    )
  );

  server = createApp().listen(0, "127.0.0.1");

  await once(server, "listening");

  const address = server.address();

  assert.ok(address && typeof address === "object");

  const base = "http://127.0.0.1:" + address.port;

  const contracts = [];

  for (const scope of ["", "/platform"]) {
    const prefix = "/api/v1/alerts" + scope;

    for (const suffix of [
      "/overview",
      "/incidents",
      "/incidents/" + resourceId,
      "/incidents/" + resourceId + "/events",
      "/rules",
      "/rules/" + resourceId,
    ]) {
      contracts.push({
        method: "GET",
        path: prefix + suffix,
      });
    }

    contracts.push({
      method: "POST",
      path: prefix + "/incidents/" +
        resourceId + "/acknowledge",
    });
  }

  assert.equal(contracts.length, 14);

  async function request(
    contract,
    authenticated,
    includeCsrf = true
  ) {
    const headers = new Headers({
      Origin: "https://getcloudpilot.in",
    });

    if (authenticated) {
      headers.set(
        "Cookie",
        SESSION_COOKIE + "=" + token + "; " +
          CSRF_COOKIE + "=" + csrf
      );
    }

    if (authenticated && includeCsrf) {
      headers.set("X-CSRF-Token", csrf);
    }

    const options = {
      method: contract.method,
      headers,
    };

    if (contract.method === "POST") {
      headers.set(
        "Content-Type",
        "application/json"
      );

      options.body = "{}";
    }

    const response = await fetch(
      base + contract.path,
      options
    );

    assert.equal(
      response.headers.get("cache-control"),
      "private, no-store",
      contract.path
    );

    const body = await response.json();

    return {
      status: response.status,
      body,
    };
  }

  // All actual Alerts endpoints without authentication.
  for (const contract of contracts) {
    const result = await request(contract, false);

    assert.equal(
      result.status,
      dedicated ? 404 : 401,
      contract.method + " " + contract.path
    );

    assert.equal(
      result.body.error.code,
      dedicated ? "NOT_FOUND" : "UNAUTHORIZED"
    );
  }

  assert.equal(sessionLookups, 0);
  assert.equal(transactions, 0);

  // All actual Alerts endpoints with a valid mocked session.
  for (const contract of contracts) {
    const result = await request(contract, true);

    assert.equal(
      result.status,
      dedicated ? 404 : 503,
      contract.method + " " + contract.path
    );

    assert.equal(
      result.body.error.code,
      dedicated ? "NOT_FOUND" : "ALERTS_UNAVAILABLE"
    );

    assert.doesNotMatch(
      JSON.stringify(result.body),
      /private isolation fixture/
    );
  }

  assert.equal(
    sessionLookups,
    dedicated ? 0 : 14
  );

  assert.equal(
    transactions,
    dedicated ? 0 : 14
  );

  // Both acknowledgement routes without the CSRF header.
  const mutations = contracts.filter(
    (contract) => contract.method === "POST"
  );

  assert.equal(mutations.length, 2);

  for (const contract of mutations) {
    const result = await request(
      contract,
      true,
      false
    );

    assert.equal(
      result.status,
      dedicated ? 404 : 403,
      contract.path
    );

    assert.equal(
      result.body.error.code,
      dedicated ? "NOT_FOUND" : "CSRF_INVALID"
    );
  }

  assert.equal(
    sessionLookups,
    dedicated ? 0 : 16
  );

  assert.equal(
    transactions,
    dedicated ? 0 : 14
  );

  // Preserve existing unauthenticated core API behavior.
  const core = await fetch(
    base + "/api/v1/auth/me"
  );

  assert.equal(core.status, 401);
  await core.text();

  const unknown = await fetch(
    base + "/api/v1/definitely-not-a-real-route"
  );

  assert.equal(unknown.status, 401);
  await unknown.text();

  console.log(
    "PASS: 14 actual Alerts endpoint contracts verified."
  );

  console.log(
    "PASS: 30 Alerts HTTP requests verified."
  );

  console.log(
    "Session lookups: " + sessionLookups
  );

  console.log(
    "Alerts transactions: " + transactions
  );

  console.log(
    "PASS: Primary routing mode verified."
  );
} finally {
  if (server) {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }

  Reflect.set(
    prisma.session,
    "findUnique",
    originalFindUnique
  );

  Reflect.set(
    prisma,
    "$transaction",
    originalTransaction
  );

  redisProducerConnection.disconnect();

  await disconnectDatabase();
}
`;

function runPrimaryProbe(dedicated: boolean): void {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      probe,
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ...fixture,
        DEDICATED_ALERTS_API_ENABLED:
          dedicated ? "true" : "false",
      },
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    },
  );

  assert.ifError(result.error);

  assert.equal(
    result.status,
    0,
    result.stderr + "\n" + result.stdout,
  );

  assert.match(
    result.stdout,
    /PASS: Primary routing mode verified/,
  );
}

test(
  "primary API excludes Alerts routes in dedicated mode",
  () => {
    runPrimaryProbe(true);
  },
);

test(
  "primary API preserves Alerts routes in legacy mode",
  () => {
    runPrimaryProbe(false);
  },
);
