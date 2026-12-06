import { createHash } from "node:crypto";
import { publicRedis } from "./public-redis";

const TTL_SECONDS = 86400;
function threadKey(agentId: string, threadId: string) {
  if (
    typeof threadId !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(threadId)
  ) {
    throw new SyntaxError("Invalid thread ID");
  }

  const digest = createHash("sha256")
    .update(`${agentId}:${threadId}`)
    .digest("hex");

  return `cloudpilot:persona:public:thread:${digest}`;
}

export async function registerPublicThread(
  url: string,
  agentId: string,
  identity: string,
  threadId: string
): Promise<void> {
  const instance = await publicRedis(url);

  const result = await instance.set(
    threadKey(agentId, threadId),
    identity,
    "EX",
    TTL_SECONDS,
    "NX"
  );

  if (result !== "OK") {
    throw new Error("Thread registration failed");
  }
}

export async function ownsPublicThread(
  url: string,
  agentId: string,
  identity: string,
  threadId: string
): Promise<boolean> {
  const instance = await publicRedis(url);

  const owner = await instance.get(
    threadKey(agentId, threadId)
  );

  return owner === identity;
}
