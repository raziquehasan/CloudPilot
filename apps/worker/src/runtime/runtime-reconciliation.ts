import { buildOwnershipLabels } from "@cloudpilot/queue";
import { interruptedByInfrastructure } from "./infrastructure-boot-policy.js";
import type { InfrastructureBootEvidence, RuntimeExecutor } from "./runtime-executor.js";

export interface RuntimeCandidate {
  id: string;
  workspaceId: string;
  projectId: string;
  deploymentId: string;
  runtimeAttempt: number;
  version: string;
  status: "CREATING" | "STARTING" | "RUNNING" | "STOPPED";
  desiredState?: string | null;
  bootGeneration?: string | null;
  dockerStartedAt?: string | null;
  containerId: string | null;
  imageId: string | null;
  containerPort: number | null;
  hostPort: number | null;
  hostBindingAddress: string | null;
}

type Actionable =
  | { kind: "stopped"; exitCode: number | null }
  | { kind: "boot-baseline" | "boot-interrupted"; evidence: InfrastructureBootEvidence; dispatchAllowed: boolean }
  | { kind: "missing" | "ownership-mismatch" | "image-mismatch" | "port-mismatch" | "abandoned" };

type RuntimeFinding = Actionable | { kind: "matched" } | { kind: "unavailable" };
type Inspector = Pick<RuntimeExecutor, "probe" | "inspectBootEvidence"> & Required<Pick<RuntimeExecutor, "inspectOwnedContainer">>;

export interface ReconciliationStore {
  load(limit: number, after: string | null): Promise<RuntimeCandidate[]>;
  settle(candidate: RuntimeCandidate, finding: Actionable, signal: AbortSignal): Promise<boolean>;
}

async function observe(runtime: RuntimeCandidate, executor: Inspector, signal: AbortSignal, bootRecovery: boolean, dispatchAllowed: boolean): Promise<RuntimeFinding> {
  // Interrupted startups were never ready. Even a running orphan must not be promoted.
  if (runtime.status !== "RUNNING" && runtime.status !== "STOPPED") return { kind: "abandoned" };
  if (!runtime.containerId || !/^[0-9a-f]{64}$/u.test(runtime.containerId)) return { kind: "ownership-mismatch" };
  if (!runtime.imageId) return { kind: "image-mismatch" };
  if (!runtime.containerPort || !runtime.hostPort || !runtime.hostBindingAddress) return { kind: "port-mismatch" };
  const { inspection, ownershipVerified } = await executor.inspectOwnedContainer(
    runtime.containerId,
    buildOwnershipLabels({
      workspaceId: runtime.workspaceId, projectId: runtime.projectId,
      deploymentId: runtime.deploymentId, runtimeInstanceId: runtime.id, attempt: runtime.runtimeAttempt,
    }),
    runtime.containerPort, runtime.hostBindingAddress, signal,
  );
  if (!inspection.exists) return { kind: "missing" };
  if (!ownershipVerified || inspection.containerId !== runtime.containerId) return { kind: "ownership-mismatch" };
  if (inspection.imageId !== runtime.imageId) return { kind: "image-mismatch" };
  if (bootRecovery && executor.inspectBootEvidence && (inspection.running || inspection.state === "exited")) {
    const evidence = await executor.inspectBootEvidence(runtime.containerId, signal);
    if (evidence.dockerStartedAt !== inspection.startedAt) return { kind: "unavailable" };
    if (!inspection.running && interruptedByInfrastructure(runtime, evidence)) {
      return { kind: "boot-interrupted", evidence, dispatchAllowed };
    }
    if (runtime.status === "RUNNING" && inspection.running && inspection.state === "running" &&
        inspection.hostPort === runtime.hostPort && evidence.hostPort === runtime.hostPort && (runtime.bootGeneration !== evidence.generation ||
        runtime.dockerStartedAt !== evidence.dockerStartedAt)) {
      return { kind: "boot-baseline", evidence, dispatchAllowed };
    }
  }
  if (!inspection.running && ["exited", "created", "dead"].includes(inspection.state)) {
    return { kind: "stopped", exitCode: inspection.exitCode };
  }
  if (!inspection.running || inspection.state !== "running") return { kind: "unavailable" };
  return { kind: inspection.hostPort === runtime.hostPort ? "matched" : "port-mismatch" };
}

export async function reconcileRuntimeState(options: {
  executor: Inspector;
  store: ReconciliationStore;
  signal: AbortSignal;
  timeoutMs: number;
  concurrency: number;
  limit: number;
  /**
   * Bind host of the active executor. Candidates recorded
   * against a different execution target (for example
   * historical local-Docker rows while the isolated
   * executor is active) are skipped: they are not this
   * executor's responsibility and must never be inspected
   * or settled through the wrong backend.
   */
  bindHost?: string;
  bootRecovery?: boolean;
  dispatchAllowed?: boolean;
}) {
  const { executor, store, limit } = options;
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = AbortSignal.any([options.signal, deadline]);
  const counts = {
    matched: 0, stopped: 0, missing: 0, "ownership-mismatch": 0, "image-mismatch": 0,
    "port-mismatch": 0, "boot-baseline": 0, "boot-interrupted": 0, abandoned: 0, unavailable: 0, stale: 0,
  };
  if (signal.aborted) return { complete: false, counts, scanned: 0, overflow: false };
  try {
    if (!(await executor.probe(signal)).available || signal.aborted) {
      return { complete: false, counts: { ...counts, unavailable: 1 }, scanned: 0, overflow: false };
    }
  } catch {
    return { complete: false, counts: { ...counts, unavailable: 1 }, scanned: 0, overflow: false };
  }
  if (signal.aborted) return { complete: false, counts, scanned: 0, overflow: false };
  let after: string | null = null;
  let overflow = false;
  let scanned = 0;
  while (!signal.aborted) {
    const candidates = await store.load(limit + 1, after);
    overflow = candidates.length > limit;
    if (overflow && !options.bootRecovery) return { complete: false, counts, scanned, overflow };

    // The extra row only indicates another page. Every admitted row in this
    // page must be processed before its last ID can advance the scan.
    const page = overflow ? candidates.slice(0, limit) : candidates;
    const scoped = options.bindHost === undefined
      ? page
      : page.filter((candidate) =>
          typeof candidate.hostBindingAddress !== "string" ||
          candidate.hostBindingAddress.length === 0 ||
          candidate.hostBindingAddress === options.bindHost);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(options.concurrency, scoped.length) }, async () => {
      while (!signal.aborted && next < scoped.length) {
        const candidate = scoped[next++]!;
        scanned++;
        try {
          const finding = await observe(candidate, executor, signal, options.bootRecovery === true, options.dispatchAllowed === true);
          if (signal.aborted) return;
          if (finding.kind === "matched" || finding.kind === "unavailable") {
            counts[finding.kind]++;
          } else if (await store.settle(candidate, finding, signal)) {
            counts[finding.kind]++;
          } else {
            counts.stale++;
          }
        } catch {
          if (!signal.aborted) counts.unavailable++;
        }
      }
    }));
    if (signal.aborted || !overflow) break;
    const nextPage = page.at(-1)?.id;
    if (!nextPage || (after !== null && nextPage <= after)) break;
    after = nextPage;
  }
  return { complete: !signal.aborted && !overflow && counts.unavailable === 0, counts, scanned, overflow };
}
