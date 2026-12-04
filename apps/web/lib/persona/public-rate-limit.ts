import Redis from "ioredis";
import { createHash } from "node:crypto";

let redis: Redis | undefined;

function getRedis(): Redis {
  const url = process.env.PERSONA_PUBLIC_REDIS_URL;

  if (!url) {
    throw new Error("Public chat Redis is not configured");
  }

  if (!redis) {
    redis = new Redis(url, {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      connectTimeout: 2000,
      commandTimeout: 2000,
      retryStrategy: attempt => Math.min(attempt * 250, 3000),
    });

    redis.on("error", () => {});
  }

  return redis;
}

const RATE_LIMIT_SCRIPT = `
local count = redis.call("INCR", KEYS[1])
if count == 1 then
  redis.call("EXPIRE", KEYS[1], ARGV[1])
end
return count
`;

export async function checkPublicRateLimit(
  identity: string
): Promise<"allowed" | "limited" | "unavailable"> {
  try {
    const client = getRedis();

    if (client.status === "wait") {
      await client.connect();
    }

    if (client.status !== "ready") {
      return "unavailable";
    }

    const hash = createHash("sha256")
      .update(identity)
      .digest("hex");

    const key = `cloudpilot:persona:public:rate:${hash}`;

    const count = await client.eval(
      RATE_LIMIT_SCRIPT,
      1,
      key,
      60
    );

    return Number(count) <= 20
      ? "allowed"
      : "limited";
  } catch {
    return "unavailable";
  }
}
