import { randomUUID } from "node:crypto";
import { dockerRead, matchesDockerIdentity } from "./collectors.mjs";

const MAX_GAP_MS = 30_000;
const bytes = (value) => Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/** One process and one immutable active inventory. Failed slots publish no observation. */
export function createDockerObservationSource(inventory, { read = dockerRead, clock = Date.now, includeCpu = false } = {}) {
  const resolve = typeof inventory === "function" ? inventory : async () => inventory;
  const collectorIncarnation = randomUUID();
  const assignments = new Map();
  let inFlight = false;
  let sequence = 0;

  async function observe(target, signal, currentSequence) {
    const { slot, containerId, workspaceId, projectId, deploymentId, runtimeInstanceId, attempt, name } = target;
    try {
      const before = await read(containerId, false, signal);
      if (!matchesDockerIdentity(before, target)) throw Error("Identity unavailable");
      const { StartedAt: dockerStartedAt, Running: running, FinishedAt: finishedAt } = before.State ?? {};
      const startedMs = Date.parse(dockerStartedAt);
      if (typeof running !== "boolean" || typeof dockerStartedAt !== "string" || dockerStartedAt.length > 40 || !(startedMs > 0)) throw Error("Docker state unavailable");
      const inspectedAt = clock();
      const stats = running ? await read(containerId, true, signal) : undefined;
      const collectedAtMs = running ? Date.parse(stats?.read) : inspectedAt;
      if (running && stats?.id !== containerId) throw Error("Stats identity unavailable");
      const after = running ? await read(containerId, false, signal) : before;
      const confirmedAt = clock();
      if (!matchesDockerIdentity(after, target) || after.State?.StartedAt !== dockerStartedAt ||
          after.State.Running !== running || after.State.FinishedAt !== finishedAt ||
          after.RestartCount !== before.RestartCount || after.HostConfig?.Memory !== before.HostConfig?.Memory ||
          !(collectedAtMs >= inspectedAt && collectedAtMs >= startedMs && collectedAtMs <= confirmedAt)) {
        throw Error("Docker observation changed");
      }

      const old = assignments.get(slot);
      const assignmentIncarnation = old?.dockerStartedAt === dockerStartedAt &&
        collectedAtMs > old.collectedAtMs && collectedAtMs - old.collectedAtMs <= MAX_GAP_MS
        ? old.assignmentIncarnation : randomUUID();
      const usage = bytes(stats?.memory_stats?.usage);
      const configuredLimit = bytes(after.HostConfig?.Memory);
      const limit = configuredLimit > 0 && (!running || stats?.memory_stats?.limit === configuredLimit)
        ? configuredLimit : undefined;
      const utilization = usage !== undefined && limit !== undefined && usage <= limit ? usage / limit : undefined;
      const observation = Object.freeze({
        slot: Number(slot), containerId, containerName: name, workspaceId, projectId, deploymentId,
        runtimeInstanceId, attempt, dockerStartedAt, assignmentIncarnation, collectorIncarnation,
        collectedAtMs, sequence: currentSequence, success: true,
        ...(includeCpu ? { cpuNs: bytes(stats?.cpu_stats?.cpu_usage?.total_usage) } : {}),
        values: Object.freeze({ running: Number(running), usage, limit, utilization }),
      });
      assignments.set(slot, observation);
      return observation;
    } catch {
      assignments.delete(slot);
      return undefined;
    }
  }

  return async () => {
    if (inFlight) throw Error("Docker observation busy");
    inFlight = true;
    try {
      const signal = AbortSignal.timeout(3500);
      const currentSequence = ++sequence;
      const inventoryNow = await resolve();
      const targets = inventoryNow.map((target) => Object.freeze({
        ...target, labels: Object.freeze({ ...target.labels }),
      }));
      const observations = [];
      for (let i = 0; i < targets.length; i += 2) {
        const batch = await Promise.all(targets.slice(i, i + 2).map((target) => observe(target, signal, currentSequence)));
        observations.push(...batch.filter(Boolean));
      }
      return Object.freeze(observations);
    } finally {
      inFlight = false;
    }
  };
}
