import { connect, type Socket } from "node:net";
import type { HostingRuntime } from "@cloudpilot/database";
import { buildOwnershipLabels } from "@cloudpilot/queue";
import { workerEnv } from "../config/env.js";
import type { RuntimeExecutor } from "../runtime/runtime-executor.js";
import { generateNetworkName } from "../runtime/runtime-config.js";

export type HostingExecutor = Pick<RuntimeExecutor, "inspectHostingPeer">;
export type HostingPeer = NonNullable<Awaited<ReturnType<NonNullable<HostingExecutor["inspectHostingPeer"]>>>>;

export async function inspectPeer(executor: HostingExecutor, runtime: HostingRuntime, signal: AbortSignal) {
  const inspect = executor.inspectHostingPeer;
  if (!inspect) return null;
  const { containerId, imageId, containerPort, hostPort, hostBindingAddress, networkName } = runtime;
  if (!containerId || !imageId || !containerPort || !hostPort || !hostBindingAddress ||
      networkName !== generateNetworkName(workerEnv.RUNTIME_NETWORK_PREFIX, runtime.projectId)) return null;
  return inspect.call(executor, {
    id: containerId, imageId, containerPort, hostPort, bindHost: hostBindingAddress, networkName,
    labels: buildOwnershipLabels({
      workspaceId: runtime.workspaceId, projectId: runtime.projectId, deploymentId: runtime.deploymentId,
      runtimeInstanceId: runtime.id, attempt: runtime.runtimeAttempt,
    }),
  }, signal);
}

export function samePeer(a: HostingPeer, b: HostingPeer | null): boolean {
  return !!b && a.address === b.address && a.port === b.port &&
    a.startedAt === b.startedAt && a.endpointId === b.endpointId;
}

/** Pin a connected TCP stream, then verify its peer identity again before sending any HTTP bytes. */
export async function connectVerifiedPeer(peer: HostingPeer, confirm: () => Promise<boolean>, signal: AbortSignal): Promise<Socket> {
  signal.throwIfAborted();
  const socket = connect({ host: peer.address, port: peer.port, family: 4 });
  const abort = () => socket.destroy();
  const ignoreError = () => {};
  socket.on("error", ignoreError);
  signal.addEventListener("abort", abort, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("close", () => reject(new Error("Connection closed")));
    });
    if (!await confirm() || socket.destroyed || signal.aborted) throw new Error("Runtime peer changed");
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
