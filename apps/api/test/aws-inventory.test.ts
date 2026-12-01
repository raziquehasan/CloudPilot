import assert from "node:assert/strict";
import test from "node:test";
import { AwsInventoryError, createAwsInventory, INVENTORY_REGION, type InventoryClients } from "../src/aws/inventory.js";

const config = { enabled: true, region: INVENTORY_REGION } as const;
const base: InventoryClients = {
  identity: async () => ({
    Account: "123456789012",
    Arn: "arn:aws:sts::123456789012:assumed-role/cloudpilot-dev-ec2-inventory/private-session",
  }),
  describe: async () => ({}),
};
const rejects = (code: AwsInventoryError["code"]) => (error: unknown) => {
  assert.ok(error instanceof AwsInventoryError);
  assert.equal(error.code, code);
  assert.equal(error.cause, undefined);
  assert.doesNotMatch(String(error), /private-fixture/);
  return true;
};

test("disabled inventory never initializes a client", async () => {
  const service = createAwsInventory({ ...config, enabled: false }, () => {
    assert.fail("factory called in disabled mode");
  });
  await assert.rejects(service.verifyIdentity(), rejects("DISABLED"));
  await assert.rejects(service.listInstances(), rejects("DISABLED"));
});

test("STS verifies a consistent assumed role and drops the session name", async () => {
  const service = createAwsInventory(config, region => {
    assert.equal(region, INVENTORY_REGION);
    return base;
  });
  assert.deepEqual(await service.verifyIdentity(), {
    accountId: "123456789012", roleName: "cloudpilot-dev-ec2-inventory", region: INVENTORY_REGION,
  });
  for (const Arn of ["arn:aws:iam::123456789012:user/example", "arn:aws:sts::111111111111:assumed-role/example/session"]) {
    const invalid = createAwsInventory(config, () => ({
      ...base, identity: async () => ({ Account: "123456789012", Arn }),
    }));
    await assert.rejects(invalid.verifyIdentity(), rejects("INVALID_RESPONSE"));
  }
});

test("pagination follows tokens, deduplicates IDs and drops infrastructure extras", async () => {
  const seen: Array<string | undefined> = [];
  const service = createAwsInventory(config, () => ({
    ...base,
    describe: async token => {
      seen.push(token);
      return {
        Reservations: [{ Instances: [{
          InstanceId: "i-0123456789abcdef0", InstanceType: "m7i-flex.large", State: { Name: "running" },
          Tags: [{ Key: "secret", Value: "private-fixture" }], PublicIpAddress: "192.0.2.10",
          PrivateIpAddress: "10.0.0.1", IamInstanceProfile: { Arn: "private-fixture" },
        }] }],
        ...(token ? {} : { NextToken: "private-fixture-token" }),
      };
    },
  }));
  assert.deepEqual(await service.listInstances(), {
    region: INVENTORY_REGION, instances: [{ id: "i-0123456789abcdef0", type: "m7i-flex.large", state: "running" }],
    truncated: false,
  });
  assert.deepEqual(seen, [undefined, "private-fixture-token"]);
});

test("pagination caps calls and rejects repeated continuation tokens", async () => {
  let calls = 0;
  const limited = createAwsInventory(config, () => ({
    ...base, describe: async () => ({ NextToken: String(++calls) }),
  }));
  assert.equal((await limited.listInstances()).truncated, true);
  assert.equal(calls, 5);
  const repeating = createAwsInventory(config, () => ({
    ...base, describe: async () => ({ NextToken: "repeat" }),
  }));
  await assert.rejects(repeating.listInstances(), rejects("INVALID_RESPONSE"));
});

test("credential errors and IAM denial expose fixed errors only", async () => {
  const fail = (name: string) => async () => {
    throw Object.assign(new Error("private-fixture"), { name, secretAccessKey: "private-fixture" });
  };
  const service = createAwsInventory(config, () => ({
    identity: fail("CredentialsProviderError"), describe: fail("UnauthorizedOperation"),
  }));
  await assert.rejects(service.verifyIdentity(), rejects("CREDENTIALS"));
  await assert.rejects(service.listInstances(), rejects("DENIED"));
});

test("the operation deadline aborts SDK requests and ignores late results", async () => {
  let observed: AbortSignal | undefined;
  let calls = 0;
  const service = createAwsInventory(config, () => ({
    ...base,
    describe: async (_token, signal) => {
      calls++;
      observed = signal;
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      return { NextToken: "late-token" };
    },
  }), 10);
  await assert.rejects(service.listInstances(), rejects("TIMEOUT"));
  assert.equal(observed?.aborted, true);
  assert.equal(calls, 1);
});
