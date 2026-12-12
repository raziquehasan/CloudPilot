import assert from "node:assert/strict";
import test from "node:test";

import {
  probeQueueWriteAccess,
  type ProbeConnection,
} from "../src/maintenance/redis-probe.js";

const KEY = "cloudpilot:diagnostic:__maintenance_probe__1";

function connection(overrides: Partial<ProbeConnection> = {}): ProbeConnection {
  return {
    status: "ready",
    set: async () => "OK",
    ...overrides,
  };
}

test("returns true when the probe write succeeds", async () => {
  const verdict = await probeQueueWriteAccess(connection(), KEY, 50);
  assert.equal(verdict, true);
});

test("returns false on a definitive NOPERM denial", async () => {
  const denied = connection({
    set: async () => {
      throw new Error("NOPERM this user has no permissions to run the 'set' command");
    },
  });
  assert.equal(await probeQueueWriteAccess(denied, KEY, 50), false);
});

test("returns false on a key-pattern NOPERM denial", async () => {
  const denied = connection({
    set: async () => {
      throw new Error("NOPERM No permissions to access a key");
    },
  });
  assert.equal(await probeQueueWriteAccess(denied, KEY, 50), false);
});

test("connection refused is inconclusive, not a denial", async () => {
  const refused = connection({
    set: async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:6379");
    },
  });
  assert.equal(await probeQueueWriteAccess(refused, KEY, 50), null);
});

test("authentication failure is inconclusive, not a denial", async () => {
  const auth = connection({
    set: async () => {
      throw new Error("WRONGPASS invalid username-password pair");
    },
  });
  assert.equal(await probeQueueWriteAccess(auth, KEY, 50), null);
});

test("an unreachable command times out as inconclusive", async () => {
  const hung = connection({
    set: () => new Promise(() => {}),
  });
  assert.equal(await probeQueueWriteAccess(hung, KEY, 20), null);
});

test("a disconnected status short-circuits without issuing commands", async () => {
  let issued = 0;
  const offline = connection({
    status: "reconnecting",
    set: async () => {
      issued += 1;
      return "OK";
    },
  });
  assert.equal(await probeQueueWriteAccess(offline, KEY, 50), null);
  assert.equal(issued, 0);
});

test("non-NOPERM reply errors are inconclusive", async () => {
  const wrongType = connection({
    set: async () => {
      throw new Error("WRONGTYPE Operation against a key");
    },
  });
  assert.equal(await probeQueueWriteAccess(wrongType, KEY, 50), null);
});
