import { DelayedError, type Job } from "bullmq";
import { TransientJobError, type QueueJob } from "@cloudpilot/queue";

/**
 * Bounded deferral for retryable authorization failures.
 *
 * GitHub's anonymous API quota resets on an hourly
 * boundary, so transient authorization-stale failures
 * need delays far longer than BullMQ's per-attempt
 * exponential backoff. `job.moveToDelayed` re-queues the
 * job without consuming an attempt; the total deferral is
 * bounded by a window measured from the job's original
 * enqueue timestamp so a permanently unavailable upstream
 * cannot postpone a deployment forever.
 */

export const RETRY_DEFERRAL_MAX_WINDOW_MS = 2 * 60 * 60_000;
const RETRY_DEFERRAL_MAX_SINGLE_MS = 65 * 60_000;
const RETRY_DEFERRAL_DEFAULT_MS = 30_000;
const RETRY_DEFERRAL_MINIMUM_MS = 5_000;

/**
 * Whether a job can currently be deferred without
 * consuming a queue attempt.
 *
 * Deferral requires a worker token and remaining
 * deferral window. Callers must check this before
 * settling a retryable failure; otherwise the
 * failure must follow the ordinary bounded retry
 * or permanent-failure path.
 */
export function retryDeferralAvailable(
  job: Job<QueueJob>,
  token: string | undefined,
): boolean {
  return (
    token !== undefined &&
    RETRY_DEFERRAL_MAX_WINDOW_MS - (Date.now() - job.timestamp) >
      RETRY_DEFERRAL_MINIMUM_MS
  );
}

/**
 * Move the job to the delayed set and terminate the
 * current attempt without recording a failure.
 *
 * Throws TransientJobError when deferral is not possible
 * (missing worker token or exhausted deferral window),
 * preserving the standard bounded-attempt retry path.
 */
export async function deferJobForRetry(
  job: Job<QueueJob>,
  token: string | undefined,
  retryAfterMs: number | null,
  reason: string,
): Promise<never> {
  const now = Date.now();
  const windowRemaining = RETRY_DEFERRAL_MAX_WINDOW_MS - (now - job.timestamp);

  if (!token || windowRemaining <= RETRY_DEFERRAL_MINIMUM_MS) {
    throw new TransientJobError(`${reason} retry deferral is unavailable.`);
  }

  const base = retryAfterMs ?? RETRY_DEFERRAL_DEFAULT_MS;
  const jitter = Math.floor(
    Math.random() * Math.min(10_000, Math.max(1_000, base * 0.1)),
  );
  const delay = Math.min(
    RETRY_DEFERRAL_MAX_SINGLE_MS,
    Math.max(RETRY_DEFERRAL_MINIMUM_MS, base) + jitter,
    windowRemaining,
  );

  try {
    await job.moveToDelayed(now + delay, token);
  } catch {
    throw new TransientJobError(`${reason} retry deferral failed.`);
  }

  throw new DelayedError();
}
