// ==================================================
// Redis queue-write probe
// ==================================================
//
// The database fence and the Redis ACL are sealed by
// the same operator procedure but not atomically. While
// the fence is briefly unsealed but the ACL still denies
// queue-key writes, starting consumers would recreate
// the denial storm sealed-maintenance mode exists to
// prevent. A single expiring probe key under a real
// queue namespace distinguishes a definitive NOPERM
// denial from inconclusive failures; only NOPERM forces
// maintenance mode. Every other outcome — refused
// connections, timeouts, disconnects, authentication
// failures, unexpected replies — is inconclusive and
// never authorizes or blocks activation by itself.
// ==================================================

export interface ProbeConnection {
  readonly status: string;

  set(
    key: string,
    value: string,
    expiryMode: "PX",
    expiryMs: number,
    condition: "NX",
  ): Promise<unknown>;
}

function isNoperm(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : String(error);

  return /NOPERM/iu.test(message);
}

/**
 * Returns true when a queue-namespace write succeeded,
 * false on a definitive ACL denial, and null when the
 * probe could not reach a verdict.
 */
export async function probeQueueWriteAccess(
  connection: ProbeConnection,
  key: string,
  timeoutMs: number,
): Promise<boolean | null> {
  if (connection.status !== "ready") {
    return null;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    await Promise.race([
      connection.set(key, "1", "PX", 1_000, "NX"),

      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("Redis maintenance probe timed out."));
        }, timeoutMs);
      }),
    ]);

    return true;
  } catch (error) {
    if (isNoperm(error)) {
      return false;
    }

    return null;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
