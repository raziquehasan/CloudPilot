import type { ContainerInspection } from "./runtime-executor.js";

export function lifecycleEffectObserved(
  action: "start" | "stop" | "restart",
  observation: Pick<ContainerInspection, "running" | "state" | "startedAt">,
  sourceStartedAt: string | null,
): boolean {
  if (action === "stop") return !observation.running && ["created", "exited"].includes(observation.state);
  if (!observation.running || observation.state !== "running") return false;
  if (action === "start") return true;
  return Boolean(sourceStartedAt && observation.startedAt &&
    Date.parse(observation.startedAt) > Date.parse(sourceStartedAt));
}
