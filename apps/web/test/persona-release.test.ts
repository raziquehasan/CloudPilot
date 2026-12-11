import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { discoverPersonaAgent } from "../lib/persona/discover-agent";
import { parsePersonaApproval, verifyPersonaApproval, type PersonaApproval } from "../lib/persona/release-policy";
import { reviewPersonaAgent } from "../lib/persona/review-agent";

const plan = {
  agentId: "dashboard-agent", version: 6, versionId: "version-six", projectId: "dashboard-project",
  credentialId: "invocation-key", baseUrl: "https://persona.example.test", reviewReference: "dashboard-review",
};
const releaseId = `${"a".repeat(40)}-1-1`;
const agent = { _id: plan.agentId, domain: plan.projectId, visibility: "private", ownerType: "Project", isActive: true };
const deploy = { agentId: plan.agentId, environment: "production", version: plan.version, versionId: plan.versionId };
const scope = { credentialId: plan.credentialId, internalCredentialId: "6b1581e054ca7e34beddb959", projectId: plan.projectId, scopes: ["agent:invoke"] };
const principal = { domain: plan.projectId, credentialId: scope.internalCredentialId, principalType: "ProjectRuntime" };
const auditor = { domain: plan.projectId, credentialId: "audit-key", principalType: "ProjectMachine" };
const snapshot = {
  agentType: "chat", systemPrompt: "A reviewed system prompt", sandboxEnabled: false,
  frontendToolsEnabled: false, webSearchEnabled: false, memoryEnabled: false, imageInputEnabled: false,
  skills: [], mcps: [], interruptOn: {},
};
const version = { id: plan.versionId, agentId: plan.agentId, version: plan.version, snapshot };

test("agent review requires a private project agent, exact deployment, invocation scope and tool-free snapshot", () => {
  const review = reviewPersonaAgent(plan, agent, version, deploy, scope, principal, auditor);
  assert.match(review.snapshotSha256, /^[a-f0-9]{64}$/);
  assert.equal(review.snapshotSha256, reviewPersonaAgent(
    plan, agent, { ...version, snapshot: Object.fromEntries(Object.entries(snapshot).reverse()) },
    deploy, scope, principal, auditor,
  ).snapshotSha256);
  for (const extra of [
    { sandboxEnabled: true }, { frontendToolsEnabled: true }, { webSearchEnabled: true }, { memoryEnabled: true },
    { restApiToolSources: ["deployment-api"] }, { knowledgeBases: ["internal-docs"] },
    { builtinTools: ["shell"] }, { interruptOn: { command: true } }, { unexpectedCapability: {} },
  ]) {
    assert.throws(() => reviewPersonaAgent(plan, agent, { ...version, snapshot: { ...snapshot, ...extra } }, deploy, scope, principal, auditor));
  }
  assert.throws(() => reviewPersonaAgent(plan, { ...agent, visibility: "public" }, version, deploy, scope, principal, auditor));
  assert.throws(() => reviewPersonaAgent(plan, agent, version, { ...deploy, version: 9 }, scope, principal, auditor));
  assert.throws(() => reviewPersonaAgent(plan, agent, version, deploy, { ...scope, scopes: ["*"] }, principal, auditor));
  assert.throws(() => reviewPersonaAgent(plan, agent, version, deploy, scope, { ...principal, domain: "another-project" }, auditor));
});

test("public visibility is allowed only for reviewed public product agents", () => {
  const publicAgent = { ...agent, visibility: "public" };

  const reviewed = reviewPersonaAgent(
    plan, publicAgent, version, deploy, scope, principal, auditor, "public",
  );
  assert.match(reviewed.snapshotSha256, /^[a-f0-9]{64}$/);
  assert.equal(reviewed.reviewReference, "public." + plan.reviewReference);

  const publicPolicy: PersonaApproval = {
    format: "phase6.1-persona-v1",
    releaseId,
    manifestSha256: "b".repeat(64),
    dashboard: null,
    public: reviewed,
  };

  assert.deepEqual(
    parsePersonaApproval(Buffer.from(JSON.stringify(publicPolicy))),
    publicPolicy,
  );

  assert.throws(() => parsePersonaApproval(Buffer.from(JSON.stringify({
    ...publicPolicy, dashboard: reviewed, public: null,
  }))));

  assert.throws(() => reviewPersonaAgent(
    plan, publicAgent, version, deploy, scope, principal, auditor, "dashboard",
  ));

  for (const audience of ["dashboard", "public"] as const) {
    const reviewedUnlisted = reviewPersonaAgent(
      plan, { ...agent, visibility: "unlisted" },
      version, deploy, scope, principal, auditor, audience,
    );
    assert.equal(reviewedUnlisted.agentId, plan.agentId);
  }

  for (const visibility of ["unknown", "", "PUBLIC", "unlisted-public"]) {
    assert.throws(() => reviewPersonaAgent(
      plan, { ...agent, visibility },
      version, deploy, scope, principal, auditor, "public",
    ));
    assert.throws(() => reviewPersonaAgent(
      plan, { ...agent, visibility },
      version, deploy, scope, principal, auditor, "dashboard",
    ));
  }

  assert.throws(() => reviewPersonaAgent(
    plan, { ...agent, visibility: "public" },
    version, deploy, scope, principal, auditor, "dashboard",
  ));

  assert.throws(() => reviewPersonaAgent(
    plan, publicAgent,
    { ...version, snapshot: { ...snapshot, memoryEnabled: true } },
    deploy, scope, principal, auditor, "public",
  ));

  assert.throws(() => reviewPersonaAgent(
    plan, publicAgent,
    { ...version, snapshot: { ...snapshot, tools: ["deployment-api"] } },
    deploy, scope, principal, auditor, "public",
  ));

  assert.throws(() => reviewPersonaAgent(
    plan, publicAgent, version, deploy,
    { ...scope, scopes: ["*"] }, principal, auditor, "public",
  ));

  assert.throws(() => reviewPersonaAgent(
    plan, publicAgent, version,
    { ...deploy, version: 99 }, scope, principal, auditor, "public",
  ));
});

test("signed release approval refuses altered bytes, an untrusted signer, and shared audiences", () => {
  const dashboard = reviewPersonaAgent(plan, agent, version, deploy, scope, principal, auditor);
  const policy: PersonaApproval = {
    format: "phase6.1-persona-v1", releaseId, manifestSha256: "b".repeat(64), dashboard, public: null,
  };
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = Buffer.from(publicKey.export({ type: "spki", format: "pem" }));
  const pin = createHash("sha256").update(pem).digest("hex");
  const bytes = Buffer.from(JSON.stringify(policy));
  const signature = sign("sha256", bytes, privateKey);
  assert.deepEqual(verifyPersonaApproval(bytes, signature, pem, pin, releaseId), policy);
  assert.throws(() => verifyPersonaApproval(Buffer.concat([bytes, Buffer.from(" ")]), signature, pem, pin, releaseId));
  assert.throws(() => verifyPersonaApproval(bytes, signature, pem, "c".repeat(64), releaseId));
  assert.throws(() => verifyPersonaApproval(bytes, signature, pem, pin, releaseId.replace("-1-1", "-1-2")));
  assert.throws(() => parsePersonaApproval(Buffer.from(JSON.stringify({ ...policy, public: dashboard }))));
});

test("client discovery accepts only a single validated runtime agent", async (t) => {
  let items: unknown[] = [{ id: "approved-runtime-agent" }];
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    assert.equal(input, "/api/persona/public/agents");
    assert.equal(init?.credentials, "same-origin");
    assert.equal(init?.cache, "no-store");
    return Response.json({ items });
  });
  const signal = new AbortController().signal;
  assert.equal(await discoverPersonaAgent("/api/persona/public", signal), "approved-runtime-agent");
  items = [{ id: "../other" }];
  assert.equal(await discoverPersonaAgent("/api/persona/public", signal), null);
  items = [{ id: "agent-one" }, { id: "agent-two" }];
  assert.equal(await discoverPersonaAgent("/api/persona/public", signal), null);
});


test("stream redacts credentials split across events", async () => {
  const { assistantStream } = await import("../lib/persona/assistant-stream");

  const events = [
    { type: "RUN_STARTED", runId: "fixture-run" },
    { type: "TEXT_MESSAGE_CHUNK", delta: "Example: sk-" },
    { type: "TEXT_MESSAGE_CHUNK", delta: "fixture123456789" },
    { type: "RUN_FINISHED" },
  ];

  const upstream = new Response(
    events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );

  const response = assistantStream(
    upstream,
    new Headers(),
    new AbortController().signal,
    reader => reader.read(),
  );

  const output = await response.text();

  assert.match(output, /\[redacted\]/);
  assert.doesNotMatch(output, /fixture123456789/);
  assert.match(output, /RUN_FINISHED/);
});


test("successful buffered response preserves safe text", async () => {
  const { assistantStream } = await import("../lib/persona/assistant-stream");

  const events = [
    { type: "RUN_STARTED", runId: "fixture-run" },
    { type: "TEXT_MESSAGE_CHUNK", delta: "CloudPilot helps " },
    { type: "TEXT_MESSAGE_CHUNK", delta: "deploy apps." },
    { type: "RUN_FINISHED" },
  ];

  const upstream = new Response(
    events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );

  const response = assistantStream(
    upstream,
    new Headers(),
    new AbortController().signal,
    reader => reader.read(),
  );

  const output = await response.text();

  assert.match(output, /CloudPilot helps deploy apps\./);
  assert.match(output, /RUN_FINISHED/);
  assert.doesNotMatch(output, /RUN_ERROR/);
});


test("incomplete assistant stream discards buffered text", async () => {
  const { assistantStream } = await import("../lib/persona/assistant-stream");

  const upstream = new Response(
    'data: {"type":"TEXT_MESSAGE_CHUNK","delta":"unfinished response"}\n\n',
    { headers: { "content-type": "text/event-stream" } },
  );

  const response = assistantStream(
    upstream,
    new Headers(),
    new AbortController().signal,
    reader => reader.read(),
  );

  const output = await response.text();

  assert.doesNotMatch(output, /unfinished response/);
  assert.match(output, /RUN_ERROR/);
  assert.doesNotMatch(output, /RUN_FINISHED/);
});


test("events after completion cannot release successful text", async () => {
  const { assistantStream } = await import("../lib/persona/assistant-stream");

  const encoder = new TextEncoder();

  const upstream = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(
          'data: {"type":"TEXT_MESSAGE_CHUNK","delta":"fixture response"}\n\n' +
          'data: {"type":"RUN_FINISHED"}\n\n'
        ));

        controller.enqueue(encoder.encode(
          'data: {"type":"RUN_ERROR"}\n\n'
        ));

        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );

  const response = assistantStream(
    upstream,
    new Headers(),
    new AbortController().signal,
    reader => reader.read(),
  );

  const output = await response.text();

  assert.doesNotMatch(output, /fixture response/);
  assert.doesNotMatch(output, /RUN_FINISHED/);
  assert.match(output, /RUN_ERROR/);
});


test("post-completion title metadata preserves successful response", async () => {
  const { assistantStream } = await import("../lib/persona/assistant-stream");

  const upstream = new Response(
    'data: {"type":"TEXT_MESSAGE_CHUNK","delta":"safe fixture response"}\n\n' +
    'data: {"type":"RUN_FINISHED"}\n\n' +
    'data: {"type":"title","title":"fixture title"}\n\n',
    { headers: { "content-type": "text/event-stream" } },
  );

  const response = assistantStream(
    upstream,
    new Headers(),
    new AbortController().signal,
    reader => reader.read(),
  );

  const output = await response.text();

  assert.match(output, /safe fixture response/);
  assert.match(output, /RUN_FINISHED/);
  assert.doesNotMatch(output, /fixture title/);
  assert.doesNotMatch(output, /RUN_ERROR/);
});


test("Redis URL requires dedicated isolated credentials", async () => {
  const { approvedRedisUrl } = await import("../lib/persona/release-policy");

  for (const url of [
    "redis://persona:fixture@127.0.0.1:6379/0",
    "redis://persona:fixture@[::1]:6379/0",
    "rediss://persona:fixture@redis.example.test:6379/0",
  ]) {
    assert.equal(approvedRedisUrl(url), true);
  }

  for (const url of [
    "redis://127.0.0.1:6379",
    "redis://default:fixture@127.0.0.1",
    "redis://persona@127.0.0.1",
    "redis://persona:fixture@redis.example.test",
    "redis://persona:fixture@127.0.0.1/1",
    "redis://persona:fixture@127.0.0.1/0?db=1",
    "redis://persona:fixture@127.0.0.1/0#fragment",
    "https://persona:fixture@127.0.0.1",
    "invalid-url",
  ]) {
    assert.equal(approvedRedisUrl(url), false);
  }
});

test("shared project permits distinct audience agents and credentials", () => {
  const dashboard = reviewPersonaAgent(
    plan, agent, version, deploy, scope, principal, auditor
  );
  const guest = {
    ...dashboard,
    agentId: "public-agent",
    versionId: "public-version",
    credentialId: "public-invocation-key",
    reviewReference: "public.review",
  };
  const policy: PersonaApproval = {
    format: "phase6.1-persona-v1",
    releaseId,
    manifestSha256: "b".repeat(64),
    dashboard,
    public: guest,
  };
  const parse = () =>
    parsePersonaApproval(Buffer.from(JSON.stringify(policy)));

  assert.deepEqual(parse(), policy);

  for (const field of ["agentId", "credentialId"] as const) {
    policy.public = { ...guest, [field]: dashboard[field] };
    assert.throws(parse);
  }
});


test("restricted DeepAgents chat accepts compatible deployed metadata", () => {
  const compatible: Record<string, unknown> = {
    ...snapshot,
    harness: "deepagents",
    harnessConfig: {},
    voiceConfig: {
      engine: "default",
      voiceModel: "fixture",
      voiceName: "fixture",
      telephonyEnabled: false,
    },
    interruptOn: {
      delete_file: true,
      edit_file: true,
      write_file: true,
    },
    builtinTools: [],
    restApiTools: [],
    storeMounts: [],
  };

  delete compatible.webSearchEnabled;

  for (const audience of ["dashboard", "public"] as const) {
    const reviewed = reviewPersonaAgent(
      plan,
      { ...agent, visibility: audience === "public" ? "public" : "private" },
      { ...version, snapshot: compatible },
      deploy, scope, principal, auditor, audience,
    );
    assert.match(reviewed.snapshotSha256, /^[a-f0-9]{64}$/);
  }

  for (const extra of [
    { harness: "unknown" },
    { harnessConfig: { tools: ["shell"] } },
    { builtinTools: undefined },
    { builtinTools: null },
    { sandboxEnabled: true },
    { webSearchEnabled: true },
    { memoryEnabled: true },
    { frontendToolsEnabled: true },
    { imageInputEnabled: true },
    { builtinTools: ["web_search"] },
    { mcps: ["external-server"] },
    { storeMounts: ["shared-storage"] },
    { restApiTools: ["deployment-api"] },
    { interruptOn: { write_file: "invalid" } },
    { interruptOn: { command: true } },
    { voiceConfig: { telephonyEnabled: true } },
    { unexpectedCapability: true },
  ]) {
    assert.throws(() => reviewPersonaAgent(
      plan, agent,
      { ...version, snapshot: { ...compatible, ...extra } },
      deploy, scope, principal, auditor,
    ));
  }
});


test("review binds public key ID to authenticated internal credential ID", () => {
  const reviewed = reviewPersonaAgent(
    plan, agent, version, deploy, scope, principal, auditor,
  );

  assert.equal(reviewed.credentialId, plan.credentialId);
  assert.notEqual(reviewed.credentialId, principal.credentialId);

  assert.throws(() => reviewPersonaAgent(
    plan, agent, version, deploy,
    { ...scope, internalCredentialId: "wrong-id" },
    principal, auditor,
  ));

  assert.throws(() => reviewPersonaAgent(
    plan, agent, version, deploy,
    { ...scope, internalCredentialId: "" },
    principal, auditor,
  ));

  assert.throws(() => reviewPersonaAgent(
    plan, agent, version, deploy,
    { ...scope, credentialId: "wrong-public-key" },
    principal, auditor,
  ));

  assert.throws(() => reviewPersonaAgent(
    plan, agent, version, deploy, scope, principal,
    { ...auditor, credentialId: principal.credentialId },
  ));
  assert.throws(() => reviewPersonaAgent(
    plan, agent, version, deploy, scope, principal,
    { ...auditor, credentialId: "" },
  ));
});

test("review accepts empty DeepAgents metadata and boolean file interrupts", () => {
  for (const harnessConfig of [null, {}]) {
    const snapshot = {
      ...version.snapshot,
      harness: "deepagents",
      harnessConfig,
      voiceConfig: { telephonyEnabled: false },
      interruptOn: {
        delete_file: false,
        edit_file: false,
        write_file: false,
      },
    };

    assert.doesNotThrow(() => reviewPersonaAgent(
      plan, agent, { ...version, snapshot },
      deploy, scope, principal, auditor,
    ));

    for (const invalid of [
      { voiceConfig: { telephonyEnabled: true } },
      { harnessConfig: { unexpected: true } },
      { interruptOn: { execute: false } },
      { sandboxEnabled: true },
      { memoryEnabled: true },
    ]) {
      assert.throws(() => reviewPersonaAgent(
        plan, agent,
        { ...version, snapshot: { ...snapshot, ...invalid } },
        deploy, scope, principal, auditor,
      ));
    }
  }
});
