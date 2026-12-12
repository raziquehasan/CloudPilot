// ==================================================
// Sealed-maintenance supervisor
// ==================================================
//
// Continuously observes the database admission/fence
// state and drives the worker between two modes:
//
//   active      - queue consumers and background
//                 producers may run (admission open,
//                 or closed while draining with the
//                 fence unsealed)
//   maintenance - the submission fence is sealed or
//                 the state cannot be observed; all
//                 queue consumers and forbidden
//                 producers must stay stopped
//
// Observation failures fail closed: the worker remains
// in (or enters) maintenance mode and retries with
// bounded exponential backoff. Transitions are
// serialized and idempotent.
// ==================================================

import type { MaintenanceObservation } from "./maintenance-state.js";

export type MaintenancePhase = "active" | "maintenance";

export interface SupervisorLogger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface MaintenanceSupervisorOptions {
  /** Base interval between observations. */
  pollIntervalMs: number;

  /** Upper bound for the observation-failure backoff. */
  maxBackoffMs: number;

  observe(): Promise<MaintenanceObservation>;

  /** Bring up queue consumers and background producers. */
  activate(): Promise<void>;

  /** Stop queue consumers and forbidden producers. */
  suspend(reason: string): Promise<void>;

  /** Current stable phase, used to skip redundant transitions. */
  phase(): MaintenancePhase;

  logger: SupervisorLogger;

  /** Aborted on worker shutdown; ends the loop. */
  signal: AbortSignal;
}

export class MaintenanceSupervisor {
  private readonly options: MaintenanceSupervisorOptions;

  private consecutiveFailures = 0;

  private transitioning = false;

  constructor(options: MaintenanceSupervisorOptions) {
    this.options = options;
  }

  private desiredPhase(
    snapshot: MaintenanceObservation | null,
  ): MaintenancePhase {
    // Fail closed: unobserved state, a sealed fence, or
    // definitively denied queue writes never authorize
    // queue consumers or producers.
    if (
      !snapshot ||
      !snapshot.observed ||
      snapshot.sealed ||
      snapshot.redisDenied === true
    ) {
      return "maintenance";
    }

    return "active";
  }

  private async apply(
    target: MaintenancePhase,
    snapshot: MaintenanceObservation | null,
  ): Promise<void> {
    const current = this.options.phase();

    if (current === target || this.transitioning) {
      return;
    }

    this.transitioning = true;

    try {
      if (target === "active") {
        await this.options.activate();
      } else {
        await this.options.suspend(
          snapshot?.observed === true && snapshot.sealed === true
            ? "submission-fence-sealed"
            : snapshot?.observed === true && snapshot.redisDenied === true
              ? "redis-queue-access-denied"
              : "maintenance-state-unavailable",
        );
      }
    } finally {
      this.transitioning = false;
    }
  }

  private nextDelayMs(): number {
    if (this.consecutiveFailures === 0) {
      return this.options.pollIntervalMs;
    }

    // Bounded exponential backoff: poll, 2x, 4x, ... capped.
    const scaled = this.options.pollIntervalMs * 2 ** this.consecutiveFailures;

    return Math.min(scaled, this.options.maxBackoffMs);
  }

  async run(): Promise<void> {
    const { signal, logger } = this.options;

    let announced = false;

    while (!signal.aborted) {
      let snapshot: MaintenanceObservation | null = null;

      try {
        snapshot = await this.options.observe();
        this.consecutiveFailures = 0;
      } catch {
        this.consecutiveFailures += 1;
        snapshot = null;

        logger.warn(
          "Maintenance state observation failed",
          { consecutiveFailures: this.consecutiveFailures },
        );
      }

      if (signal.aborted) {
        return;
      }

      const target = this.desiredPhase(snapshot);

      if (!announced) {
        announced = true;
        logger.info("Worker maintenance supervision state", {
          phase: target,
          observed: snapshot?.observed ?? false,
          sealed: snapshot?.observed === true ? snapshot.sealed : null,
          redisDenied: snapshot?.redisDenied === true,
        });
      }

      try {
        await this.apply(target, snapshot);
      } catch (error) {
        logger.warn(
          "Maintenance mode transition failed",
          {
            target,
            errorName:
              error instanceof Error ? error.name : "UnknownError",
          },
        );
      }

      const delayMs = this.nextDelayMs();

      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delayMs);

        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };

        if (signal.aborted) {
          onAbort();
          return;
        }

        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
}
