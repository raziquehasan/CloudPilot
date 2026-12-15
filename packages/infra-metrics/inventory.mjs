import { dockerListManaged, dockerRead, ownershipLabelKeys } from "./collectors.mjs";

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MAX_SLOTS = 8;
const MAX_DISCOVERY = 64;
const DEFAULT_TTL_MS = 5_000;

const LABEL_FOR = {
  workspaceId: ownershipLabelKeys.workspace,
  projectId: ownershipLabelKeys.project,
  deploymentId: ownershipLabelKeys.deployment,
  runtimeInstanceId: ownershipLabelKeys.runtimeInstance,
};

function targetFromInspect(info) {
  if (!info || info.Id == null) return undefined;
  const containerId = info.Id;
  const imageId = info.Image;
  const name = info.Name;
  const labels = info.Config?.Labels ?? {};
  if (labels[ownershipLabelKeys.managed] !== "true") return undefined;
  if (typeof containerId !== "string" || !/^[a-f0-9]{64}$/.test(containerId) ||
      typeof imageId !== "string" || !/^sha256:[a-f0-9]{64}$/.test(imageId) ||
      typeof name !== "string" || !name.startsWith("/")) return undefined;
  const ids = {};
  for (const [field, key] of Object.entries(LABEL_FOR)) {
    const value = labels[key];
    if (typeof value !== "string" || !UUID.test(value)) return undefined;
    ids[field] = value;
  }
  const attemptLabel = labels[ownershipLabelKeys.attempt];
  const attempt = typeof attemptLabel === "string" && /^[1-9][0-9]{0,9}$/.test(attemptLabel)
    ? Number(attemptLabel) : undefined;
  if (attempt === undefined) return undefined;
  // The canonical managed name embeds project, deployment and attempt. A
  // container whose name disagrees with its ownership labels is not a
  // trustworthy inventory member.
  const expected = `/cloudpilot-${ids.projectId}-${ids.deploymentId}-${attempt}`;
  if (name !== expected) return undefined;
  return {
    containerId, imageId,
    workspaceId: ids.workspaceId, projectId: ids.projectId,
    deploymentId: ids.deploymentId, runtimeInstanceId: ids.runtimeInstanceId,
    attempt, name,
    labels: {
      [ownershipLabelKeys.managed]: labels[ownershipLabelKeys.managed],
      [ownershipLabelKeys.workspace]: ids.workspaceId,
      [ownershipLabelKeys.project]: ids.projectId,
      [ownershipLabelKeys.deployment]: ids.deploymentId,
      [ownershipLabelKeys.runtimeInstance]: ids.runtimeInstanceId,
      [ownershipLabelKeys.attempt]: String(attempt),
    },
  };
}

/**
 * Resolve the active managed-container inventory from the local Docker engine.
 * Discovery is label-scoped (cloudpilot.managed=true), fully inspected, and
 * deterministically slotted by container name so slots stay stable across
 * process restarts. Invalid or mislabeled members are excluded rather than
 * trusted; at most MAX_SLOTS targets are served.
 */
export function createDockerInventoryResolver({
  list = dockerListManaged,
  read = dockerRead,
  clock = Date.now,
  ttlMs = DEFAULT_TTL_MS,
  maxSlots = MAX_SLOTS,
  maxDiscovery = MAX_DISCOVERY,
} = {}) {
  let cached;
  let pending;
  return async () => {
    if (cached && clock() - cached.at < ttlMs) return cached.targets;
    pending ??= (async () => {
      const signal = AbortSignal.timeout(4_000);
      const ids = (await list(signal)).slice(0, maxDiscovery);
      const found = [];
      for (let i = 0; i < ids.length; i += 4) {
        const batch = await Promise.all(ids.slice(i, i + 4).map((id) => read(id, false, signal).catch(() => null)));
        for (const info of batch) {
          const target = targetFromInspect(info);
          if (target) found.push(target);
        }
      }
      found.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const targets = found.slice(0, maxSlots).map((target, index) => ({ ...target, slot: String(index + 1) }));
      cached = { at: clock(), targets };
      return targets;
    })().finally(() => { pending = undefined; });
    return pending;
  };
}
