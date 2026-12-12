import assert from "node:assert/strict";
import test from "node:test";

import {
  MaintenanceSupervisor,
  type MaintenancePhase,
  type SupervisorLogger,
} from "../src/maintenance/maintenance-supervisor.js";
import type { MaintenanceObservation } from "../src/maintenance/maintenance-state.js";

const silent: SupervisorLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

const ACTIVE: MaintenanceObservation = { observed: true, open: true, sealed: false, epoch: "1" };
const DRAIN: MaintenanceObservation = { observed: true, open: false, sealed: false, epoch: "2" };
const SEALED: MaintenanceObservation = { observed: true, open: false, sealed: true, epoch: "2" };
const UNKNOWN: MaintenanceObservation = { observed: false, open: null, sealed: true, epoch: null };

interface Harness {
  supervisor: MaintenanceSupervisor;
  controller: AbortController;
  observations: MaintenanceObservation[];
  observeQueue: Array<MaintenanceObservation | Error>;
  activations: string[];
  suspensions: string[];
  phase: () => MaintenancePhase;
  setPhase: (phase: MaintenancePhase) => void;
}

function harness(options: {
  pollIntervalMs?: number;
  observe?: () => Promise<MaintenanceObservation>;
} = {}): Harness {
  const state = {
    observations: [] as MaintenanceObservation[],
    activations: [] as string[],
    suspensions: [] as string[],
    phase: "maintenance" as MaintenancePhase,
    queue: [] as Array<MaintenanceObservation | Error>,
    observeImpl: options.observe,
  };

  const controller = new AbortController();

  const supervisor = new MaintenanceSupervisor({
    pollIntervalMs: options.pollIntervalMs ?? 5,
    maxBackoffMs: 40,
    observe: async () => {
      if (state.observeImpl) return state.observeImpl();
      const next = state.queue.length > 0
        ? state.queue.shift()!
        : ACTIVE;
      if (next instanceof Error) throw next;
      state.observations.push(next);
      return next;
    },
    activate: async () => {
      state.activations.push("activate");
      state.phase = "active";
    },
    suspend: async (reason) => {
      state.suspensions.push(reason);
      state.phase = "maintenance";
    },
    phase: () => state.phase,
    logger: silent,
    signal: controller.signal,
  });

  return {
    supervisor,
    controller,
    get observations() { return state.observations; },
    get observeQueue() { return state.queue; },
    get activations() { return state.activations; },
    get suspensions() { return state.suspensions; },
    phase: () => state.phase,
    setPhase: (phase) => { state.phase = phase; },
  } as Harness;
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("activates when admission is open", async () => {
  const h = harness();
  h.observeQueue.push(ACTIVE);
  const run = h.supervisor.run();
  await waitFor(() => h.activations.length === 1);
  h.controller.abort();
  await run;
  assert.equal(h.phase(), "active");
});

test("activates during closed-but-unsealed drain", async () => {
  const h = harness();
  h.observeQueue.push(DRAIN);
  const run = h.supervisor.run();
  await waitFor(() => h.activations.length === 1);
  h.controller.abort();
  await run;
});

test("stays in maintenance while sealed", async () => {
  const h = harness({ observe: async () => SEALED });
  const run = h.supervisor.run();
  await new Promise((resolve) => setTimeout(resolve, 60));
  h.controller.abort();
  await run;
  assert.equal(h.activations.length, 0);
  assert.equal(h.suspensions.length, 0);
});

test("unobserved state fails closed into maintenance", async () => {
  const h = harness();
  h.setPhase("active");
  h.observeQueue.push(UNKNOWN);
  const run = h.supervisor.run();
  await waitFor(() => h.suspensions.length === 1);
  assert.equal(h.suspensions[0], "maintenance-state-unavailable");
  h.controller.abort();
  await run;
});

test("sealed transition suspends with fence reason", async () => {
  const h = harness();
  h.setPhase("active");
  h.observeQueue.push(SEALED);
  const run = h.supervisor.run();
  await waitFor(() => h.suspensions.length === 1);
  assert.equal(h.suspensions[0], "submission-fence-sealed");
  h.controller.abort();
  await run;
});

test("redis queue-write denial suspends with redis reason", async () => {
  const h = harness();
  h.setPhase("active");
  h.observeQueue.push({ ...ACTIVE, redisDenied: true });
  const run = h.supervisor.run();
  await waitFor(() => h.suspensions.length === 1);
  assert.equal(h.suspensions[0], "redis-queue-access-denied");
  h.controller.abort();
  await run;
});

test("redis denial alone keeps an unsealed database in maintenance", async () => {
  const h = harness({ observe: async () => ({ ...DRAIN, redisDenied: true }) });
  const run = h.supervisor.run();
  await new Promise((resolve) => setTimeout(resolve, 60));
  h.controller.abort();
  await run;
  assert.equal(h.activations.length, 0);
});

test("repeated close and reopen transitions are handled", async () => {
  const h = harness();
  h.observeQueue.push(
    ACTIVE, SEALED, ACTIVE, SEALED, ACTIVE,
  );
  const run = h.supervisor.run();
  await waitFor(() => h.activations.length === 2 && h.suspensions.length === 2);
  h.controller.abort();
  await run;
  assert.deepEqual(h.activations, ["activate", "activate"]);
  assert.deepEqual(h.suspensions, [
    "submission-fence-sealed",
    "submission-fence-sealed",
  ]);
});

test("observation failure enters maintenance and backs off", async () => {
  let calls = 0;
  const h = harness({
    observe: async () => {
      calls += 1;
      if (calls <= 3) throw new Error("db down");
      return ACTIVE;
    },
  });
  h.setPhase("active");
  const run = h.supervisor.run();
  await waitFor(() => h.suspensions.length === 1, 1_000);
  await waitFor(() => h.activations.length === 1, 3_000);
  h.controller.abort();
  await run;
  assert.ok(calls >= 4);
});

test("activation failure is retried on the next observation", async () => {
  let attempts = 0;
  const controller = new AbortController();
  let phase: MaintenancePhase = "maintenance";
  const supervisor = new MaintenanceSupervisor({
    pollIntervalMs: 5,
    maxBackoffMs: 40,
    observe: async () => ACTIVE,
    activate: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("redis not ready");
      phase = "active";
    },
    suspend: async () => { phase = "maintenance"; },
    phase: () => phase,
    logger: silent,
    signal: controller.signal,
  });
  const run = supervisor.run();
  await waitFor(() => attempts >= 2, 2_000);
  controller.abort();
  await run;
  assert.equal(phase, "active");
});

test("shutdown aborts the observation loop promptly", async () => {
  const h = harness();
  h.observeQueue.push(SEALED);
  const run = h.supervisor.run();
  await new Promise((resolve) => setTimeout(resolve, 20));
  h.controller.abort();
  await run;
});
