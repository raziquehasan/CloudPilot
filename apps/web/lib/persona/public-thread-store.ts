import Redis from "ioredis";
import { createHash } from "node:crypto";

const TTL_SECONDS = 86400;
let client: Redis | undefined;

function redis() {
  const url = process.env.PERSONA_PUBLIC_REDIS_URL;

  if (!url) {
    throw new Error("Public Redis is not configured");
  }

  client ??= new Redis(url, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 3000,
    commandTimeout: 3000,
    retryStrategy: attempt =>
      Math.min(attempt * 250, 3000),
  });

  return client;
}

async function connection() {
  const instance = redis();

  if (instance.status === "wait") {
    await instance.connect();
  }

  if (instance.status !== "ready") {
    throw new Error("Public Redis unavailable");
  }

  return instance;
}

function threadKey(threadId: string) {
  if (
    typeof threadId !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(threadId)
  ) {
    throw new SyntaxError("Invalid thread ID");
  }

  const digest = createHash("sha256")
    .update(threadId)
    .digest("hex");

  return `cloudpilot:persona:public:thread:${digest}`;
}

export async function registerPublicThread(
  identity: string,
  threadId: string
): Promise<void> {
  const instance = await connection();

  const result = await instance.set(
    threadKey(threadId),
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
  identity: string,
  threadId: string
): Promise<boolean> {
  const instance = await connection();

  const owner = await instance.get(
    threadKey(threadId)
  );

  return owner === identity;
}
