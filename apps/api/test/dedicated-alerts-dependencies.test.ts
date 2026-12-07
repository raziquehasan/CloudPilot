import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const policy = String.raw`
const forbidden =
  /(?:^|[/\\])(?:ioredis|bullmq|redis|@redis|socket\.io|socket\.io-client|@aws-sdk|dockerode|docker-modem|queue-producer|deployment-outbox|log-gateway|log-distribution)(?:[/\\.]|$)/i;

function rejectDependency(value) {
  if (
    typeof value === "string" &&
    (
      value === "@cloudpilot/queue" ||
      value.startsWith("@cloudpilot/queue/") ||
      forbidden.test(value)
    )
  ) {
    throw new Error(
      "CLOUDPILOT_ALERTS_FORBIDDEN_DEPENDENCY: " + value
    );
  }
}
`;

const loader = policy + String.raw`
export async function resolve(
  specifier,
  context,
  nextResolve
) {
  rejectDependency(specifier);

  const result = await nextResolve(
    specifier,
    context
  );

  rejectDependency(result.url);

  return result;
}
`;

const loaderUrl =
  "data:text/javascript;base64," +
  Buffer.from(loader).toString("base64");

const preload = `
import Module, {
  register,
  createRequire,
} from "node:module";

import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

${policy}

register(${JSON.stringify(loaderUrl)}, import.meta.url);

const originalLoad = Module._load;

Module._load = function (
  request,
  parent,
  isMain
) {
  rejectDependency(request);

  const resolved = Module._resolveFilename(
    request,
    parent,
    isMain
  );

  rejectDependency(resolved);

  return originalLoad.apply(this, arguments);
};

const require = createRequire(
  pathToFileURL(
    resolve(process.cwd(), "package.json")
  )
);

const blocked = [
  "ioredis",
  "bullmq",
  "socket.io",
  "@aws-sdk/client-ec2",
  "dockerode",
  "@cloudpilot/queue",
];

const marker =
  /CLOUDPILOT_ALERTS_FORBIDDEN_DEPENDENCY/;

for (const dependency of blocked) {
  await assert.rejects(
    () => import(dependency),
    marker
  );

  assert.throws(
    () => require(dependency),
    marker
  );
}

assert.equal(
  typeof require("node:assert/strict").equal,
  "function"
);

assert.equal(
  typeof (await import("node:assert/strict")).equal,
  "function"
);

console.log(
  "PASS: 12 dependency rejection assertions."
);

console.log(
  "PASS: Allowed dependency controls."
);
`;

const preloadUrl =
  "data:text/javascript;base64," +
  Buffer.from(preload).toString("base64");

test(
  "dedicated Alerts authentication runs without forbidden runtime dependencies",
  { timeout: 90_000 },
  () => {
    // A nested Node.js test runner must not inherit
    // the parent test worker's internal context.
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      AWS_EC2_METADATA_DISABLED: "true",
      DOTENV_CONFIG_QUIET: "true",
    };

    delete childEnv.NODE_TEST_CONTEXT;

    const result = spawnSync(
      process.execPath,
      [
        "--import",
        preloadUrl,
        "--import",
        "tsx",
        "--test",
        "--test-timeout=60000",
        "test/dedicated-alerts-auth.test.ts",
      ],
      {
        cwd: process.cwd(),
        env: childEnv,
        encoding: "utf8",
        timeout: 75_000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
    );

    assert.ifError(result.error);

    const output =
      result.stdout + "\n" + result.stderr;

    assert.equal(
      result.status,
      0,
      output,
    );

    assert.match(
      output,
      /PASS: 12 dependency rejection assertions/,
    );

    assert.match(
      output,
      /PASS: Allowed dependency controls/,
    );

    assert.doesNotMatch(
      output,
      /CLOUDPILOT_ALERTS_FORBIDDEN_DEPENDENCY/,
    );

    assert.doesNotMatch(
      output,
      /being called recursively|skipping running files/,
    );

    assert.match(
      output,
      /dedicated Alerts API with production edge authentication and mocked Prisma/,
    );
  },
);