import assert from "node:assert/strict";
import test from "node:test";

import { prisma } from "@cloudpilot/database";

import { observeMaintenanceState } from "../src/maintenance/maintenance-state.js";

// Requires a migrated test database. The fence table is created
// only when absent and removed again when this test created it,
// so shared schemas are left untouched.
const enabled =
  process.env.MAINTENANCE_STATE_LIVE === "true" &&
  typeof process.env.DATABASE_URL === "string" &&
  process.env.DATABASE_URL.length > 0;

test("observeMaintenanceState against real PostgreSQL", { skip: !enabled }, async () => {
  const fenceExists = await prisma.$queryRaw<
    Array<{ present: boolean }>
  >`SELECT to_regclass('public.submission_fence') IS NOT NULL AS present`;

  const hadFence = fenceExists[0]?.present === true;

  if (!hadFence) {
    await prisma.$executeRaw`
      CREATE TABLE public.submission_fence (
        singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
        sealed boolean NOT NULL DEFAULT false
      )
    `;
    await prisma.$executeRaw`
      INSERT INTO public.submission_fence (singleton, sealed)
      VALUES (true, false)
    `;
  }

  try {
    const open = await observeMaintenanceState(prisma);
    assert.equal(open.observed, true);
    assert.equal(typeof open.epoch, "string");

    if (hadFence) {
      // Only exercise the sealed path on a fence this test owns.
      return;
    }

    await prisma.$executeRaw`
      UPDATE public.submission_fence SET sealed = true WHERE singleton
    `;

    const sealed = await observeMaintenanceState(prisma);
    assert.equal(sealed.observed, true);
    assert.equal(sealed.sealed, true);

    await prisma.$executeRaw`
      UPDATE public.submission_fence SET sealed = false WHERE singleton
    `;

    const unsealed = await observeMaintenanceState(prisma);
    assert.equal(unsealed.observed, true);
    assert.equal(unsealed.sealed, false);
  } finally {
    if (!hadFence) {
      await prisma.$executeRaw`DROP TABLE public.submission_fence`;
    }
  }
});
