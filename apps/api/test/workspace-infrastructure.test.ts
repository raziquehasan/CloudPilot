import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import express from "express";
import {
  createWorkspaceInventory,
  normalizeInstances,
  WorkspaceInventoryError,
  type AwsWorkspaceBinding,
  type InventoryClients,
} from "../src/aws/workspace-inventory.js";
import { createInfrastructureRouter, type InfrastructureRouteDependencies } from "../src/controllers/infrastructure.controller.js";

const workspaceA = "e0186ee8-35a4-4a2d-b35b-3dad19602470";
const workspaceB = "d60c0686-1ec7-4eab-9270-97063d3d73ea";
const binding: AwsWorkspaceBinding = {
  workspaceId: workspaceA,
  roleArn: "arn:aws:iam::123456789012:role/cloudpilot-inventory",
  accountId: "123456789012",
  externalId: "external-fixture",
  region: "ap-southeast-2",
};

const noOpClients: InventoryClients = {
  identity: async () => ({ Account: "123456789012", Arn: "arn:aws:sts::123456789012:assumed-role/cloudpilot-inventory/test-session" }),
  instances: async () => ({}),
  vpcs: async () => ({}),
  subnets: async () => ({}),
  securityGroups: async () => ({}),
  buckets: async () => ({}),
  bucketRegion: async () => null,
  alarms: async () => ({}),
  metrics: async () => [],
};

const expectCode = (code: WorkspaceInventoryError["code"]) => (error: unknown) => {
  assert.ok(error instanceof WorkspaceInventoryError);
  assert.equal(error.code, code);
  assert.doesNotMatch(error.message, /external-fixture|test-session/);
  return true;
};

test("workspace inventory stays disabled without constructing AWS clients", async () => {
  const inventory = createWorkspaceInventory(false, binding, () => {
    assert.fail("AWS client factory must not run while disabled");
  });
  await assert.rejects(inventory.listInstances(), expectCode("DISABLED"));
});

test("each live inventory request verifies both the configured account and assumed role", async () => {
  let observed: AwsWorkspaceBinding | undefined;
  const wrongAccount = createWorkspaceInventory(true, binding, async received => {
    observed = received;
    return { ...noOpClients, identity: async () => ({ Account: "999999999999", Arn: "arn:aws:sts::999999999999:assumed-role/cloudpilot-inventory/session" }) };
  });
  await assert.rejects(wrongAccount.listInstances(), expectCode("IDENTITY_MISMATCH"));
  assert.equal(observed?.workspaceId, workspaceA);

  const wrongRole = createWorkspaceInventory(true, binding, async () => ({
    ...noOpClients,
    identity: async () => ({ Account: "123456789012", Arn: "arn:aws:sts::123456789012:assumed-role/other-role/session" }),
  }));
  await assert.rejects(wrongRole.listBuckets(), expectCode("IDENTITY_MISMATCH"));
});

test("normalization retains only validated inventory fields", () => {
  const rows = normalizeInstances([{
    InstanceId: "i-0123456789abcdef0",
    InstanceType: "m7i-flex.large",
    State: { Name: "running" },
    Placement: { AvailabilityZone: "ap-southeast-2a" },
    Tags: [{ Key: "Name", Value: "api-node" }, { Key: "credential", Value: "private-fixture" }],
    PublicIpAddress: "192.0.2.1",
  }], "ap-southeast-2");
  assert.deepEqual(rows, [{
    id: "i-0123456789abcdef0",
    name: "api-node",
    type: "m7i-flex.large",
    region: "ap-southeast-2",
    availabilityZone: "ap-southeast-2a",
    state: "running",
  }]);
  assert.doesNotMatch(JSON.stringify(rows), /private-fixture|192\.0\.2\.1/);
});

test("S3, networking, and alarm responses are reduced to bounded display metadata", async () => {
  const inventory = createWorkspaceInventory(true, binding, async () => ({
    ...noOpClients,
    buckets: async () => ({ Buckets: [{ Name: "sample-bucket", CreationDate: new Date("2025-01-01T00:00:00.000Z"), Secret: "private-fixture" }] }),
    bucketRegion: async () => "ap-southeast-2",
    vpcs: async () => ({ Vpcs: [{ VpcId: "vpc-0123456789abcdef0", CidrBlock: "10.0.0.0/16", State: "available", IsDefault: false, Tags: [{ Key: "Name", Value: "main" }], Secret: "private-fixture" }] }),
    subnets: async () => ({}),
    securityGroups: async () => ({}),
    alarms: async () => ({ MetricAlarms: [{ AlarmName: "cpu-alert", StateValue: "OK", Namespace: "AWS/EC2", MetricName: "CPUUtilization", PrivateData: "private-fixture" }] }),
  }));
  const [storage, networking, monitoring] = await Promise.all([
    inventory.listBuckets(), inventory.listNetworking(), inventory.listAlarms(),
  ]);
  assert.deepEqual(storage.items, [{ name: "sample-bucket", region: "ap-southeast-2", createdAt: "2025-01-01T00:00:00.000Z" }]);
  assert.deepEqual(networking.vpcs, [{ id: "vpc-0123456789abcdef0", cidrBlock: "10.0.0.0/16", state: "available", isDefault: false, name: "main" }]);
  assert.deepEqual(monitoring.items, [{ name: "cpu-alert", state: "OK", description: null, metricName: "CPUUtilization", namespace: "AWS/EC2", updatedAt: null }]);
  assert.doesNotMatch(JSON.stringify([storage, networking, monitoring]), /private-fixture/);
});

test("HTTP routes scope connection reads/writes to server-resolved workspace and enforce admin/CSRF", async t => {
  const saved = new Map<string, AwsWorkspaceBinding>();
  const lookupCalls: string[] = [];
  let active: { workspaceId: string; role: string } = { workspaceId: workspaceA, role: "MEMBER" };
  const deps: InfrastructureRouteDependencies = {
    authenticate: (req, _res, next) => {
      req.userId = "c0f41af7-10e6-40ea-bd7f-9f4f04eea7ec";
      req.sessionId = "session-fixture";
      next();
    },
    csrf: (req, res, next) => req.get("x-csrf-token") === "csrf-fixture"
      ? next()
      : res.status(403).json({ success: false, error: { code: "CSRF_INVALID", message: "Request could not be verified." } }),
    enabled: true,
    activeWorkspace: async () => active,
    findConnection: async workspaceId => {
      lookupCalls.push(workspaceId);
      const current = saved.get(workspaceId);
      return current ? { ...current, lastVerifiedAt: null, createdAt: new Date(), updatedAt: new Date() } : null;
    },
    saveConnection: async input => { saved.set(input.workspaceId, input); },
    removeConnection: async workspaceId => { saved.delete(workspaceId); },
  };
  const app = express();
  app.use(express.json());
  app.use("/infrastructure", createInfrastructureRouter(deps));
  app.use("/disabled-infrastructure", createInfrastructureRouter({ ...deps, enabled: false }));
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const root = `http://127.0.0.1:${address.port}/infrastructure`;

  const memberWrite = await fetch(`${root}/connection`, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-csrf-token": "csrf-fixture" },
    body: JSON.stringify({ roleArn: binding.roleArn }),
  });
  assert.equal(memberWrite.status, 403);

  active = { workspaceId: workspaceA, role: "OWNER" };
  const invalidCsrf = await fetch(`${root}/connection`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ roleArn: binding.roleArn }),
  });
  assert.equal(invalidCsrf.status, 403);

  const callerWorkspace = await fetch(`${root}/connection`, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-csrf-token": "csrf-fixture" },
    body: JSON.stringify({ roleArn: binding.roleArn, workspaceId: workspaceB }),
  });
  assert.equal(callerWorkspace.status, 400);

  const invalidRole = await fetch(`${root}/connection`, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-csrf-token": "csrf-fixture" },
    body: JSON.stringify({ roleArn: "arn:aws:iam::123456789012:user/not-a-role" }),
  });
  assert.equal(invalidRole.status, 400);

  const save = await fetch(`${root}/connection`, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-csrf-token": "csrf-fixture" },
    body: JSON.stringify({ roleArn: binding.roleArn }),
  });
  assert.equal(save.status, 200);
  const payload = await save.json() as { data: AwsWorkspaceBinding };
  assert.equal(payload.data.workspaceId, workspaceA);
  assert.equal(payload.data.accountId, "123456789012");
  assert.equal(saved.has(workspaceB), false);

  active = { workspaceId: workspaceB, role: "OWNER" };
  const stale = await fetch(`${root}/connection?expectedWorkspaceId=${workspaceA}`);
  assert.equal(stale.status, 409);
  assert.equal(stale.headers.get("cache-control"), "private, no-store");
  assert.equal(lookupCalls.at(-1), workspaceA);

  const readB = await fetch(`${root}/connection?workspaceId=${workspaceA}`);
  assert.equal(readB.status, 200);
  assert.equal(lookupCalls.at(-1), workspaceB);
  const readBBody = await readB.json() as { data: { state: string; roleArn: string | null } };
  assert.equal(readBBody.data.state, "NOT_CONFIGURED");
  assert.equal(readBBody.data.roleArn, null);

  const disabled = await fetch(`http://127.0.0.1:${address.port}/disabled-infrastructure/compute`);
  assert.equal(disabled.status, 503);
  const disabledBody = await disabled.json() as { error: { message: string } };
  assert.equal(disabledBody.error.message, "AWS inventory is disabled.");
  assert.doesNotMatch(JSON.stringify(disabledBody), /credential|diagnostic|external-fixture/i);
});
