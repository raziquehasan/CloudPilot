import type { InfrastructureBootEvidence } from "./runtime-executor.js";

/** Require an explicitly desired running state, an observed source startup,
 * and a daemon shutdown window that contains the actual container exit. */
export function interruptedByInfrastructure(runtime: {
  desiredState?: string | null;
  bootGeneration?: string | null;
  dockerStartedAt?: string | null;
}, evidence: InfrastructureBootEvidence): boolean {
  const stop = evidence.previousStop;
  if (runtime.desiredState !== "RUNNING" || !runtime.bootGeneration || !runtime.dockerStartedAt ||
      runtime.bootGeneration === evidence.generation || stop?.generation !== runtime.bootGeneration ||
      runtime.dockerStartedAt !== evidence.dockerStartedAt || stop.sourceStartedAt !== runtime.dockerStartedAt) return false;
  const exited = Date.parse(evidence.finishedAt ?? "");
  const stopped = Date.parse(stop.at);
  return exited >= stopped && exited <= stopped + 180_000 && exited <= Date.parse(evidence.startedAt);
}
