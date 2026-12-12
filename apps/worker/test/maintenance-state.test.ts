import assert from "node:assert/strict";
import test from "node:test";

import {
  observeMaintenanceState,
  type MaintenanceQueryClient,
} from "../src/maintenance/maintenance-state.js";

interface Scenario {
  catalog?: unknown[];
  admission?: unknown[];
  fence?: unknown[];
  failOn?: number;
}

function fakeClient(scenario: Scenario): MaintenanceQueryClient & { calls: number } {
  const client = {
    calls: 0,
    async $queryRaw(strings: TemplateStringsArray): Promise<unknown> {
      client.calls += 1;
      if (scenario.failOn === client.calls) {
        throw new Error("database unavailable");
      }
      const sql = strings.join("?");
      if (sql.includes("to_regclass")) return scenario.catalog ?? [];
      if (sql.includes("maintenance_admission")) return scenario.admission ?? [];
      if (sql.includes("submission_fence")) return scenario.fence ?? [];
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  return client;
}

const CATALOG_BOTH = [{ admission: true, fence: true }];
const CATALOG_NO_FENCE = [{ admission: true, fence: false }];
const CATALOG_LEGACY = [{ admission: false, fence: false }];

test("sealed fence reports sealed maintenance state", async () => {
  const state = await observeMaintenanceState(fakeClient({
    catalog: CATALOG_BOTH,
    admission: [{ open: false, epoch: "16" }],
    fence: [{ sealed: true }],
  }));
  assert.deepEqual(state, { observed: true, open: false, sealed: true, epoch: "16" });
});

test("unsealed closed admission is active for draining", async () => {
  const state = await observeMaintenanceState(fakeClient({
    catalog: CATALOG_BOTH,
    admission: [{ open: false, epoch: "15" }],
    fence: [{ sealed: false }],
  }));
  assert.deepEqual(state, { observed: true, open: false, sealed: false, epoch: "15" });
});

test("open admission is active", async () => {
  const state = await observeMaintenanceState(fakeClient({
    catalog: CATALOG_BOTH,
    admission: [{ open: true, epoch: "17" }],
    fence: [{ sealed: false }],
  }));
  assert.equal(state.observed, true);
  assert.equal(state.open, true);
  assert.equal(state.sealed, false);
});

test("missing fence table means no seal is possible", async () => {
  const state = await observeMaintenanceState(fakeClient({
    catalog: CATALOG_NO_FENCE,
    admission: [{ open: false, epoch: "3" }],
  }));
  assert.deepEqual(state, { observed: true, open: false, sealed: false, epoch: "3" });
});

test("pre-admission schema is legacy active", async () => {
  const state = await observeMaintenanceState(fakeClient({ catalog: CATALOG_LEGACY }));
  assert.deepEqual(state, { observed: true, open: null, sealed: false, epoch: null });
});

test("missing admission singleton row fails closed", async () => {
  const state = await observeMaintenanceState(fakeClient({
    catalog: CATALOG_BOTH,
    admission: [],
    fence: [{ sealed: false }],
  }));
  assert.equal(state.observed, false);
  assert.equal(state.sealed, true);
});

test("missing fence singleton row fails closed", async () => {
  const state = await observeMaintenanceState(fakeClient({
    catalog: CATALOG_BOTH,
    admission: [{ open: true, epoch: "1" }],
    fence: [],
  }));
  assert.equal(state.observed, false);
});

test("database failure propagates for supervisor backoff", async () => {
  const client = fakeClient({ catalog: CATALOG_BOTH, failOn: 1 });
  await assert.rejects(() => observeMaintenanceState(client));
});

test("empty catalog result fails closed", async () => {
  const state = await observeMaintenanceState(fakeClient({ catalog: [] }));
  assert.equal(state.observed, false);
});
