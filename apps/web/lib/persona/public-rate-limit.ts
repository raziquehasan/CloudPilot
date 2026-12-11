import { createHash } from "node:crypto";
import { publicRedis } from "./public-redis";

const RATE_LIMIT_SCRIPT = `
local count = redis.call("INCR", KEYS[1])
if count == 1 then
  redis.call("EXPIRE", KEYS[1], ARGV[1])
end
return count
`;

export async function checkPublicRateLimit(
  url: string, identity: string
): Promise<"allowed" | "limited" | "unavailable"> {
  try {
    const client = await publicRedis(url);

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

    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) {
      return "unavailable";
    }

    return count <= 20
      ? "allowed"
      : "limited";
  } catch {
    return "unavailable";
  }
}
