import assert from "node:assert/strict";
import test from "node:test";
import { interruptedByInfrastructure } from "../src/runtime/infrastructure-boot-policy.js";
import { reconcileRuntimeState, type RuntimeCandidate, type ReconciliationStore } from "../src/runtime/runtime-reconciliation.js";
import type { ContainerInspection, InfrastructureBootEvidence } from "../src/runtime/runtime-executor.js";
import type { Prisma } from "@cloudpilot/database";

test("boot eligibility applies the public source gate without changing GitHub App evidence requirements", async () => {
  process.env.DATABASE_URL ??= "postgresql://fixture:fixture@127.0.0.1:1/fixture";
  process.env.REDIS_URL ??= "redis://127.0.0.1:1";
  const trustedFixture = process.env.CLOUDPILOT_PUBLIC_GIT_TEST_EXECUTION === "true";
  if (trustedFixture) Object.assign(process.env, {
    PUBLIC_GIT_TRUSTED_EXECUTION_ENABLED: "true", ISOLATED_TRUSTED_EXECUTION_ENABLED: "true",
    BUILD_EXECUTOR: "isolated", RUNTIME_EXECUTOR: "isolated", BUILD_TRUSTED_REPOSITORIES: "fixture/demo",
    ISOLATED_BACKEND_ID: "fixture-backend",
    ISOLATED_BUILD_BACKEND_URL: "http://127.0.0.1:1", ISOLATED_RUNTIME_BACKEND_URL: "http://127.0.0.1:1",
    ISOLATED_BUILD_BACKEND_TOKEN: "fixture-build-token", ISOLATED_RUNTIME_BACKEND_TOKEN: "fixture-runtime-token",
    ISOLATED_RUNTIME_HOST: "10.1.2.3",
  });
  const { bootRuntimeEligible } = await import("../src/runtime/infrastructure-boot-store.js");
  const commitSha = "a".repeat(40);
  const repository = { provider: "GITHUB", fullName: "fixture/demo", isArchived: false,
    sourceType: "GITHUB_APP", externalId: "551", installation: { status: "ACTIVE" } as { status: string } | null };
  const record = {
    desiredState: "RUNNING", containerId: "container", imageId: "image", networkName: "network",
    containerPort: 4000, hostPort: 32000, build: { status: "SUCCEEDED", resolvedCommitSha: commitSha, imageId: "image" },
    deployment: { status: "RUNNING", commitSha, environment: "DEVELOPMENT", createdAt: new Date(),
      project: { repository }, sourcePreparation: { status: "READY", repositoryFullName: repository.fullName, resolvedCommitSha: commitSha } },
  };
  const tx = {
    deploymentRuntimeInstance: { findFirst: async ({ include }: { include?: unknown }) => include ? record : null },
    runtimeLifecycleIntent: { findFirst: async () => null }, deployment: { findFirst: async () => null },
  } as unknown as Prisma.TransactionClient;
  const scope = { workspaceId: "workspace", projectId: "project", deploymentId: "deployment", runtimeInstanceId: "runtime" };
  assert.ok(await bootRuntimeEligible(tx, scope));
  repository.sourceType = "PUBLIC_GIT";
  repository.installation = null;
  assert.equal(Boolean(await bootRuntimeEligible(tx, scope)), trustedFixture);
  // Public Git authorization is dynamic: any valid public
  // repository identity is eligible, not just allowlisted IDs.
  repository.externalId = "552";
  assert.equal(Boolean(await bootRuntimeEligible(tx, scope)), trustedFixture);
  repository.externalId = "not-a-repository-id";
  assert.equal(await bootRuntimeEligible(tx, scope), null);
  repository.sourceType = "GITHUB_APP";
  assert.equal(await bootRuntimeEligible(tx, scope), null);
  repository.installation = { status: "ACTIVE" };
  record.desiredState = "STOPPED";
  assert.equal(await bootRuntimeEligible(tx, scope), null);
});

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
    load: async (limit, after) => rows.filter(row => after === null || row.id > after).slice(0, limit),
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

test("boot reconciliation processes full pages before advancing and includes the final tenant", async () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({ ...runtime, id: `11111111-1111-4111-a111-11111111111${i}` }));
  const f = fixture(rows);
  const cursors: Array<string | null> = [];
  const load = f.options.store.load;
  f.options.store.load = async (limit, after) => {
    assert.equal(f.findings.length, cursors.length * 2);
    cursors.push(after);
    return load(limit, after);
  };
  const summary = await reconcileRuntimeState({ ...f.options, limit: 2 });
  assert.deepEqual(cursors, [null, rows[1]!.id, rows[3]!.id]);
  assert.equal(summary.scanned, 5);
  assert.equal(summary.counts["boot-interrupted"], 5);
  assert.equal(summary.complete, true);
  assert.equal(summary.overflow, false);
});

test("a successful final page does not mark an inventory with an unavailable page complete", async () => {
  const rows = Array.from({ length: 3 }, (_, i) => ({ ...runtime, id: `11111111-1111-4111-a111-11111111111${i}` }));
  const f = fixture(rows);
  let inspected = 0;
  f.options.executor.inspectBootEvidence = async () => {
    if (++inspected === 2) throw new Error("temporary backend failure");
    return evidence;
  };
  const summary = await reconcileRuntimeState({ ...f.options, limit: 1 });
  assert.equal(summary.scanned, 3);
  assert.equal(summary.counts["boot-interrupted"], 2);
  assert.equal(summary.counts.unavailable, 1);
  assert.equal(summary.complete, false);
});

test("an interrupted boot page cannot advance the scan or authorize startup", async () => {
  const f = fixture([runtime, { ...runtime, id: "99999999-9999-4999-a999-999999999999" }]);
  const controller = new AbortController();
  const load = f.options.store.load;
  let loads = 0;
  f.options.store.load = async (limit, after) => { loads++; return load(limit, after); };
  f.options.executor.inspectBootEvidence = async () => { controller.abort(); return evidence; };
  const summary = await reconcileRuntimeState({ ...f.options, limit: 1, signal: controller.signal });
  assert.equal(loads, 1);
  assert.equal(f.findings.length, 0);
  assert.equal(summary.complete, false);
  assert.equal(summary.overflow, true);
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
