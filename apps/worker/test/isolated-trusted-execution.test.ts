import assert from "node:assert/strict";
import test from "node:test";

// ==================================================
// Trusted remote execution policy tests
//
// The workerEnv singleton parses process.env at first
// import, so the operator flag must be set before the
// modules under test are dynamically imported.
// ==================================================

process.env.RUNTIME_EXECUTOR = "isolated";
process.env.ISOLATED_RUNTIME_BACKEND_URL = "http://127.0.0.1:1";
process.env.ISOLATED_RUNTIME_BACKEND_TOKEN = "test-runtime-token";
process.env.ISOLATED_RUNTIME_HOST = "172.31.14.213";
process.env.ISOLATED_BACKEND_ID = "test-backend";
process.env.ISOLATED_RUNTIME_PORT_MIN = "20000";
process.env.ISOLATED_RUNTIME_PORT_MAX = "60999";
process.env.ISOLATED_TRUSTED_EXECUTION_ENABLED = "true";

const { trustedRemoteExecutionAllowed, isolatedExecutionLevel } = await import(
  "../src/runtime/execution-target.js"
);
const { workerEnv } = await import("../src/config/env.js");

test("trusted remote execution requires verified resource limits", () => {
  assert.equal(workerEnv.ISOLATED_TRUSTED_EXECUTION_ENABLED, true);
  assert.equal(trustedRemoteExecutionAllowed(true), true);
  // Capability degradation fails closed even with the
  // operator flag enabled.
  assert.equal(trustedRemoteExecutionAllowed(false), false);
});

test("isolatedExecutionLevel grades backend capabilities for admission", () => {
  const caps = (overrides: Record<string, unknown> = {}) => ({
    available: true,
    supportsStrongIsolation: false,
    supportsResourceLimits: true,
    supportsNetworkIsolation: false,
    ...overrides,
  });
  // Production backend shape: resource limits only, under
  // the enabled operator flag -> trusted grade.
  assert.equal(isolatedExecutionLevel(caps()), "trusted");
  // Full isolation verification -> untrusted grade.
  assert.equal(isolatedExecutionLevel(caps({
    supportsStrongIsolation: true,
    supportsNetworkIsolation: true,
  })), "untrusted");
  // Unreachable, unauthenticated or identity-mismatched
  // backends report unavailable -> none.
  assert.equal(isolatedExecutionLevel(caps({ available: false })), "none");
  assert.equal(isolatedExecutionLevel(null), "none");
  // Missing resource limits fails closed even with the flag.
  assert.equal(isolatedExecutionLevel(caps({ supportsResourceLimits: false })), "none");
});

test("trusted remote execution flag is default-disabled", async () => {
  // A fresh parse without the flag must reject trusted
  // remote execution regardless of backend capabilities.
  const { parseWorkerEnv } = await import("../src/config/env.js");
  const env = parseWorkerEnv({
    ...process.env,
    ISOLATED_TRUSTED_EXECUTION_ENABLED: undefined,
  });
  assert.equal(env.ISOLATED_TRUSTED_EXECUTION_ENABLED, false);
});
