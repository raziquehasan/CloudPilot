import assert from "node:assert/strict";
import test from "node:test";
import { lifecycleEffectObserved } from "../src/runtime/runtime-lifecycle-policy.js";

test("a restart replay requires evidence of a newer running container start", () => {
  const source = "2026-12-01T15:20:30.123Z";
  const running = { running: true, state: "running" as const, startedAt: source };
  assert.equal(lifecycleEffectObserved("restart", running, source), false);
  assert.equal(lifecycleEffectObserved("restart", { ...running, startedAt: "2026-12-01T15:20:32Z" }, source), true);
  assert.equal(lifecycleEffectObserved("restart", { ...running, startedAt: "2026-12-01T15:20:20Z" }, source), false);
  assert.equal(lifecycleEffectObserved("restart", { ...running, startedAt: null }, source), false);
  assert.equal(lifecycleEffectObserved("restart", running, null), false);
});

test("start and stop settle only on observable stable states", () => {
  assert.equal(lifecycleEffectObserved("start", { running: true, state: "paused", startedAt: null }, null), false);
  assert.equal(lifecycleEffectObserved("start", { running: true, state: "running", startedAt: null }, null), true);
  assert.equal(lifecycleEffectObserved("stop", { running: false, state: "restarting", startedAt: null }, null), false);
  assert.equal(lifecycleEffectObserved("stop", { running: false, state: "exited", startedAt: null }, null), true);
});
