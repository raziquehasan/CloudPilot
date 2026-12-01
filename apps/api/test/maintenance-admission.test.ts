import assert from "node:assert/strict";
import test from "node:test";
import { MaintenanceAdmissionUnavailable, requireMaintenanceAdmission } from "@cloudpilot/database";
import type { Prisma } from "@cloudpilot/database";

test("admission requires one explicit positive database result", async () => {
  for (const rows of [[{ allowed: true }], [{ allowed: false }], [], [{ allowed: null }]]) {
    const statements: string[] = [];
    const tx = {
      $executeRaw(sql: TemplateStringsArray) {
        statements.push(sql.join(""));
        return Promise.resolve(0);
      },
      $queryRaw() {
        return Promise.resolve(rows);
      },
    } as unknown as Prisma.TransactionClient;
    if (rows[0]?.allowed === true) {
      await requireMaintenanceAdmission(tx);
    } else {
      await assert.rejects(requireMaintenanceAdmission(tx), MaintenanceAdmissionUnavailable);
    }
    assert.deepEqual(statements, [
      "SET LOCAL lock_timeout = '1s'",
      "SET LOCAL statement_timeout = '4s'",
    ]);
  }
});

test("admission maps infrastructure failures to a sanitized refusal", async () => {
  const tx = {
    $executeRaw: async () => 0,
    $queryRaw: async () => { throw new Error("private connection detail"); },
  } as unknown as Prisma.TransactionClient;
  await assert.rejects(requireMaintenanceAdmission(tx), {
    message: "Workload admission is unavailable",
  });
});
