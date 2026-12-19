import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const generationId = z.string().regex(/^[0-9a-f-]{36}:[0-9a-f]{32}$/u);
const markerSchema = z.object({
  generation: generationId,
  stopping: z.literal(false),
  startedAt: z.string().datetime({ offset: true }),
  previousStop: z.object({ generation: generationId, at: z.string().datetime({ offset: true }), containers: z.record(z.string().regex(/^[0-9a-f]{64}$/u), z.string()) }).nullable(),
});

export async function readInfrastructureGeneration(stateRoot: string) {
  const path = join(stateRoot, "infrastructure-generation.json");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let marker: z.infer<typeof markerSchema>;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022) !== 0 || info.size > 256 * 1024) {
      throw new Error("Infrastructure generation unavailable");
    }
    marker = markerSchema.parse(JSON.parse(await file.readFile("utf8")));
  } finally {
    await file.close();
  }
  const bootId = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  if (!marker.generation.startsWith(`${bootId}:`)) throw new Error("Infrastructure generation is stale");
  return marker;
}
