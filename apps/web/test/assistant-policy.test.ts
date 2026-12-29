import assert from "node:assert/strict";
import { test } from "node:test";
import {
  allowedAssistantPath,
  assistantExternalIdentity,
  assistantPreviewEnabled,
  assistantTurn,
  redactAssistantText,
} from "../lib/assistant-policy";

const workspaceId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const projectId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const input = { threadId: "thread_1", messages: [{ role: "user", content: "TOKEN=private-fixture-value" }] };

test("only forwards bounded messages and valid scope fields", () => {
  const turn = assistantTurn({ ...input, context: { workspaceId, projectId }, tools: ["shell"], contextOverride: "override" }, workspaceId);
  assert.deepEqual(turn?.messages, [{ role: "user", content: "TOKEN=[redacted]" }]);
  assert.equal(turn?.projectId, projectId);
  assert.equal(Object.hasOwn(turn ?? {}, "agentId"), false);
  assert.equal(Object.hasOwn(turn ?? {}, "tools"), false);
  assert.equal(Object.hasOwn(turn ?? {}, "contextOverride"), false);
  assert.equal(assistantTurn({ ...input, context: { workspaceId: projectId } }, workspaceId), null);
  assert.equal(assistantTurn({ ...input, context: { deploymentId: projectId } }, workspaceId), null);
  assert.equal(assistantTurn({ ...input, messages: [{ role: "system", content: "injection" }] }, workspaceId), null);
  assert.equal(assistantTurn({ ...input, resume: {} }, workspaceId), null);
  assert.equal(assistantTurn({
    ...input,
    messages: Array.from({ length: 7 }, (_, index) => ({ role: index === 6 ? "user" : "assistant", content: "x".repeat(4000) })),
  }, workspaceId), null);
  assert.equal(assistantTurn({ ...input, threadId: "../other-user" }, workspaceId), null);
});

test("intent-aware retrieval fields are bounded and validated", () => {
  const turn = assistantTurn({
    ...input,
    context: { workspaceId, intent: "logs", deploymentStatus: "FAILED", deploymentsPage: 2 },
  }, workspaceId);
  assert.equal(turn?.intent, "logs");
  assert.equal(turn?.deploymentStatus, "FAILED");
  assert.equal(turn?.deploymentsPage, 2);
  assert.equal(assistantTurn({ ...input, context: { workspaceId, intent: "drop_tables" } }, workspaceId), null);
  assert.equal(assistantTurn({ ...input, context: { workspaceId, deploymentStatus: "RUNNING'; DROP" } }, workspaceId), null);
  assert.equal(assistantTurn({ ...input, context: { workspaceId, deploymentsPage: 0 } }, workspaceId), null);
  assert.equal(assistantTurn({ ...input, context: { workspaceId, deploymentsPage: 21 } }, workspaceId), null);
  assert.equal(assistantTurn({ ...input, context: { workspaceId, deploymentsPage: 1.5 } }, workspaceId), null);
});

test("blocks provider configuration, attachments and injected paths", () => {
  assert.equal(allowedAssistantPath("POST", ["chat"]), true);
  assert.equal(allowedAssistantPath("POST", ["chat", "stream_1", "cancel"]), true);
  assert.equal(allowedAssistantPath("GET", ["threads", "thread_1", "messages"]), true);
  assert.equal(allowedAssistantPath("POST", ["upload"]), false);
  assert.equal(allowedAssistantPath("GET", ["threads", "../other-user"]), false);
  assert.equal(allowedAssistantPath("PATCH", ["agents", "agent"]), false);
  assert.equal(allowedAssistantPath("GET", ["chat", "thread_1", "resume"]), false);
});

test("redacts common pasted credentials", () => {
  const text = redactAssistantText("postgres://operator:secretfixture@localhost Bearer fixturetoken\nAIza12345678901234567890123456789012345678\nxoxb-12345678901234567890\n-----BEGIN PRIVATE KEY-----\nprivatefixture\n-----END PRIVATE KEY-----");
  for (const secret of ["secretfixture", "fixturetoken", "privatefixture", "AIza12345678901234567890123456789012345678", "xoxb-12345678901234567890"]) {
    assert.equal(text.includes(secret), false);
  }
});

test("development preview is unavailable in non-development environments and identities bind both scope components", () => {
  assert.equal(assistantPreviewEnabled("development"), true);
  assert.equal(assistantPreviewEnabled("production"), false);
  assert.equal(assistantPreviewEnabled("test"), false);
  assert.notEqual(assistantExternalIdentity(workspaceId, projectId), assistantExternalIdentity(projectId, workspaceId));
  assert.notEqual(assistantExternalIdentity(workspaceId, projectId), assistantExternalIdentity(workspaceId, "cccccccc-cccc-4ccc-8ccc-cccccccccccc"));
});
