import assert from "node:assert/strict";
import test from "node:test";
import { interruptedByInfrastructure } from "../src/runtime/infrastructure-boot-policy.js";
import { reconcileRuntimeState, type RuntimeCandidate, type ReconciliationStore } from "../src/runtime/runtime-reconciliation.js";
import type { ContainerInspection, InfrastructureBootEvidence } from "../src/runtime/runtime-executor.js";

const source = "2026-12-18T10:00:00.123456789Z";
const generation = "old-host:daemon";
const runtime: RuntimeCandidate = {
  id: "11111111-1111-4111-a111-111111111111", workspaceId: "22222222-2222-4222-a222-222222222222",
  projectId: "33333333-3333-4333-a333-333333333333", deploymentId: "44444444-4444-4444-a444-444444444444",
  runtimeAttempt: 1, version: "1", status: "RUNNING", desiredState: "RUNNING", bootGeneration: generation,
  dockerStartedAt: source, containerId: "a".repeat(64), imageId: `sha256:${"b".repeat(64)}`,
  containerPort: 8080, hostPort: 32768, hostBindingAddress: "10.1.2.3",
};
const evidence: InfrastructureBootEvidence = {
  generation: "new-host:daemon", startedAt: "2026-12-19T10:00:00Z",
  previousStop: { generation, at: "2026-12-18T11:00:00Z", sourceStartedAt: source },
  dockerStartedAt: source, finishedAt: "2026-12-18T11:00:05Z", hostPort: null,
};

test("a host reboot or daemon restart with exact shutdown cohort authorizes recovery", () => {
  assert.equal(interruptedByInfrastructure(runtime, evidence), true);
  assert.equal(interruptedByInfrastructure(runtime, { ...evidence, generation: "old-host:new-daemon" }), true);
});
test("control-plane and backend process restarts, ordinary crashes, unknown legacy and user stops never authorize boot start", () => {
  for (const invalid of [
    { ...evidence, generation }, { ...evidence, previousStop: null },
    { ...evidence, finishedAt: "2026-12-18T10:59:59Z" }, { ...evidence, finishedAt: "2026-12-18T11:10:00Z" },
    { ...evidence, finishedAt: null }, { ...evidence, dockerStartedAt: "2026-12-18T10:00:01Z" },
    { ...evidence, previousStop: { ...evidence.previousStop!, sourceStartedAt: "different" } },
  ]) assert.equal(interruptedByInfrastructure(runtime, invalid), false);
  assert.equal(interruptedByInfrastructure({ ...runtime, desiredState: "STOPPED" }, evidence), false);
  assert.equal(interruptedByInfrastructure({ ...runtime, desiredState: null }, evidence), false);
  assert.equal(interruptedByInfrastructure({ ...runtime, bootGeneration: null }, evidence), false);
});

const exited: ContainerInspection = { exists: true, containerId: runtime.containerId, imageId: runtime.imageId,
  state: "exited", running: false, startedAt: source, hostPort: null, exitCode: 0 };
function fixture(rows: RuntimeCandidate[] = [runtime], observation = exited, ownershipVerified = true) {
  const findings: Parameters<ReconciliationStore["settle"]>[1][] = [];
  let active = 0, peak = 0;
  const store: ReconciliationStore = {
    load: async () => rows,
    settle: async (_row, finding) => { findings.push(finding); return true; },
  };
  const executor = {
    probe: async () => ({ available: true, runtimeType: "isolated", supportsResourceLimits: true,
      supportsNetworkIsolation: true, supportsStrongIsolation: true }),
    inspectOwnedContainer: async () => {
      active++; peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5)); active--;
      return { ownershipVerified, inspection: observation };
    },
    inspectBootEvidence: async () => evidence,
  };
  return { findings, peak: () => peak, options: { store, executor, bootRecovery: true,
    dispatchAllowed: true, signal: new AbortController().signal, limit: 20, concurrency: 2, timeoutMs: 2000 } };
}

test("reconciliation dispatches only evidence-backed interruptions and bounds concurrent inspections", async () => {
  const f = fixture(Array.from({ length: 8 }, () => runtime));
  const result = await reconcileRuntimeState(f.options);
  assert.equal(result.counts["boot-interrupted"], 8);
  assert.equal(f.peak(), 2);
  assert.ok(f.findings.every(finding => finding.kind === "boot-interrupted" && finding.dispatchAllowed));
});
test("closed Redis gate retains interruption evidence without authorizing dispatch", async () => {
  const f = fixture();
  await reconcileRuntimeState({ ...f.options, dispatchAllowed: false });
  assert.equal(f.findings[0]?.kind, "boot-interrupted");
  assert.equal("dispatchAllowed" in f.findings[0]! && f.findings[0].dispatchAllowed, false);
});
test("missing, foreign, mismatched and unavailable backend observations cannot reserve recovery", async () => {
  for (const [observation, owned, kind] of [
    [{ ...exited, exists: false }, false, "missing"], [exited, false, "ownership-mismatch"],
    [{ ...exited, imageId: `sha256:${"c".repeat(64)}` }, true, "image-mismatch"],
  ] as const) {
    const f = fixture([runtime], observation, owned);
    await reconcileRuntimeState(f.options);
    assert.equal(f.findings[0]?.kind, kind);
  }
  const f = fixture();
  f.options.executor.inspectBootEvidence = async () => { throw new Error("unavailable"); };
  assert.equal((await reconcileRuntimeState(f.options)).complete, false);
  assert.equal(f.findings.length, 0);
});
test("flag disabled, intentional stop and ordinary crash use original stopped reconciliation", async () => {
  const disabled = fixture();
  await reconcileRuntimeState({ ...disabled.options, bootRecovery: false });
  assert.equal(disabled.findings[0]?.kind, "stopped");
  const intentional = fixture([{ ...runtime, desiredState: "STOPPED" }]);
  await reconcileRuntimeState(intentional.options);
  assert.equal(intentional.findings[0]?.kind, "stopped");
});
