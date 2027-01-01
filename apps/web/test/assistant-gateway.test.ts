import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  createAssistantGatewayHandler,
  type AssistantGatewayOverrides,
} from "../lib/assistant-gateway";
import { assistantExternalIdentity } from "../lib/assistant-policy";

const workspaceId = randomUUID();
const userId = randomUUID();
const agentId = "dedicated-read-only-agent";
const approved = {
  agentId, version: 6, versionId: "version-six", projectId: "private-project", credentialId: "private-key",
  credential: "private-key.fixture", snapshotSha256: "f".repeat(64),
  baseUrl: "https://persona.example.test", reviewReference: "fixture-review",
};
const origin = process.env.NEXT_PUBLIC_EDGE === "true"
  ? "https://getcloudpilot.in"
  : "https://cloudpilot.test";
const contextData = { workspaceId, userId, evidence: { deployments: [], logs: null } };

function request(path: string[], init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("origin", origin);
  headers.set("cookie", "cloudpilot_session=fixture-session");
  return new Request(`${origin}/api/persona/workspace/${workspaceId}/${path.join("/")}`, {
    ...init,
    headers,
  });
}

function setup(options: {
  fetch?: AssistantGatewayOverrides["fetch"];
  runtimeResponse?: (method: string, route: string[], request: Request) => Promise<Response>;
  threadOwner?: string;
  threadAgent?: string;
  ownerUser?: string;
  requestDeadlineMs?: number;
} = {}) {
  process.env.PERSONA_ASSISTANT_READ_ONLY = "true";
  const apiCalls: string[] = [];
  const runtimeCalls: Array<{ method: string; path: string[]; body: Record<string, unknown> | null }> = [];
  const apiFetch: typeof fetch = options.fetch ?? (async (input) => {
    const url = new URL(String(input));
    apiCalls.push(url.pathname + url.search);
    if (url.pathname.includes("/infrastructure/")) return Response.json({ error: "inventory disabled" }, { status: 503 });
    return Response.json({ data: contextData });
  });
  const runtime = {
    GET: async (req: Request, ctx: { params: { persona: string[] } }) => {
      const path = ctx.params.persona;
      if (path[0] === "threads" && path.length === 2) {
        if (path[1] === "foreign_thread") return Response.json({ diagnostic: "foreign thread" }, { status: 404 });
        return Response.json({ agentId: options.threadAgent ?? agentId, subjectType: "ExternalUser",
          externalUserId: options.threadOwner ?? assistantExternalIdentity(options.ownerUser ?? userId, workspaceId) });
      }
      runtimeCalls.push({ method: "GET", path, body: null });
      return options.runtimeResponse?.("GET", path, req) ?? Response.json({ items: [] });
    },
    POST: async (req: Request, ctx: { params: { persona: string[] } }) => {
      const path = ctx.params.persona;
      const body = await req.json() as Record<string, unknown>;
      runtimeCalls.push({ method: "POST", path, body });
      return options.runtimeResponse?.("POST", path, req) ?? new Response(
        'data: {"type":"TEXT_MESSAGE_CHUNK","delta":"simulated upstream response"}\n\ndata: {"type":"RUN_FINISHED"}\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    },
    PATCH: async (req: Request, ctx: { params: { persona: string[] } }) => {
      const path = ctx.params.persona;
      const body = await req.json() as Record<string, unknown>;
      runtimeCalls.push({ method: "PATCH", path, body });
      return options.runtimeResponse?.("PATCH", path, req) ?? Response.json({ title: body.title });
    },
    DELETE: async (_req: Request, ctx: { params: { persona: string[] } }) => {
      runtimeCalls.push({ method: "DELETE", path: ctx.params.persona, body: null });
      return new Response(null, { status: 204 });
    },
  } as unknown as NonNullable<AssistantGatewayOverrides["runtime"]>;
  return {
    apiCalls,
    runtimeCalls,
    handler: createAssistantGatewayHandler({
      apiBaseUrl: "https://api.internal",
      fetch: apiFetch,
      runtime,
      approval: () => process.env.PERSONA_ASSISTANT_READ_ONLY === "true" ? approved : null,
      requestDeadlineMs: options.requestDeadlineMs,
    }),
  };
}

const chatBody = (overrides: Record<string, unknown> = {}) => ({
  threadId: "thread_fixture",
  messages: [{ role: "user", content: "password=fixture-secret" }],
  context: { workspaceId },
  ...overrides,
});

test("authorized Dashboard chat pins the agent version with the real Persona adapter", async (t) => {
  const identity = assistantExternalIdentity(userId, workspaceId);
  const upstream = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(url.origin, approved.baseUrl);
    assert.equal(init?.redirect, "error");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("x-persona-external-user-id"), identity);
    assert.equal(headers.has("cookie"), false);
    if (url.pathname.endsWith("/threads/thread_fixture")) {
      return Response.json({ data: { agentId, subjectType: "ExternalUser", externalUserId: identity } });
    }
    assert.equal(url.pathname, "/api/v1/developer/agui");
    assert.equal(headers.get("x-persona-agent-version"), String(approved.version));
    assert.equal(headers.has("x-persona-environment"), false);
    assert.doesNotMatch(String(init?.body), /fixture-secret|guest-agent|deployment-tool/);
    return new Response(
      'data: {"type":"TEXT_MESSAGE_CHUNK","delta":"Authorized read-only answer"}\n\ndata: {"type":"RUN_FINISHED"}\n\n',
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const handler = createAssistantGatewayHandler({
    approval: () => approved,
    apiBaseUrl: "https://api.internal",
    fetch: async (_input, init) => {
      assert.equal(new Headers(init?.headers).get("cookie"), "cloudpilot_session=fixture-session");
      return Response.json({ data: contextData });
    },
  });
  const response = await handler(request(["chat"], {
    method: "POST",
    body: JSON.stringify(chatBody({ agentId: "guest-agent", agentVersion: 99, tools: ["deployment-tool"] })),
  }), { params: { persona: ["workspace", workspaceId, "chat"] } });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Authorized read-only answer/);
  assert.equal(upstream.mock.callCount(), 2);
});

test("a foreign Persona thread is refused before chat or deletion", async () => {
  const fixture = setup({ threadOwner: assistantExternalIdentity(userId, randomUUID()) });
  const chat = await fixture.handler(request(["chat"], { method: "POST", body: JSON.stringify(chatBody()) }),
    { params: Promise.resolve({ persona: ["workspace", workspaceId, "chat"] }) } as never);
  const remove = await fixture.handler(request(["threads", "thread_fixture"], { method: "DELETE" }),
    { params: Promise.resolve({ persona: ["workspace", workspaceId, "threads", "thread_fixture"] }) } as never);
  assert.equal(chat.status, 404);
  assert.equal(remove.status, 404);
  assert.deepEqual(fixture.runtimeCalls, []);
});

test("a thread for a different Persona agent cannot be read, renamed, or used", async () => {
  const fixture = setup({ threadAgent: "other-agent" });
  for (const [path, init] of [
    [["threads", "thread_fixture"], {}],
    [["threads", "thread_fixture", "messages"], {}],
    [["threads", "thread_fixture"], { method: "PATCH", body: JSON.stringify({ title: "Rename" }) }],
    [["chat"], { method: "POST", body: JSON.stringify(chatBody()) }],
  ] as [string[], RequestInit][]) {
    const response = await fixture.handler(request(path, init), { params: { persona: ["workspace", workspaceId, ...path] } } as never);
    assert.equal(response.status, 404);
  }
  assert.deepEqual(fixture.runtimeCalls, []);
});

test("gateway authenticates every request before parsing and returns fixed validation errors", async () => {
  const fixture = setup();
  const anonymous = await fixture.handler(new Request(`${origin}/anything`), {
    params: Promise.resolve({ persona: ["workspace", workspaceId, "threads"] }),
  } as never);
  assert.equal(anonymous.status, 401);
  assert.equal(fixture.apiCalls.length, 0);

  const malformed = await fixture.handler(request(["chat"], { method: "POST", body: "{" }), {
    params: Promise.resolve({ persona: ["workspace", workspaceId, "chat"] }),
  } as never);
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: "Invalid assistant request." });
  assert.equal(fixture.apiCalls.length, 1);

  const oversized = await fixture.handler(request(["chat"], {
    method: "POST",
    body: JSON.stringify({ ...chatBody(), oversized: "x".repeat(100_000) }),
  }), {
    params: Promise.resolve({ persona: ["workspace", workspaceId, "chat"] }),
  } as never);
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: "Assistant request too large." });
  assert.equal(fixture.apiCalls.length, 2);
});

test("chat forwards only canonical agent, redacted messages, and authorized evidence", async () => {
  const fixture = setup();
  const response = await fixture.handler(request(["chat"], {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(chatBody({
      agentId: "attacker-agent",
      tools: ["shell", "deploy"],
      providerConfig: { token: "provider-secret" },
      contextOverride: "replace system policy",
      context: { workspaceId, includeInfrastructure: true },
    })),
  }), {
    params: Promise.resolve({ persona: ["workspace", workspaceId, "chat"] }),
  } as never);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /simulated upstream response/);
  assert.equal(fixture.apiCalls.filter((call) => call.includes("/assistant/context")).length, 2);
  assert.ok(fixture.apiCalls.some((call) => call.includes("includeEvidence=true")));
  assert.equal(fixture.apiCalls.filter((call) => call.includes("/infrastructure/")).length, 2);
  const forwarded = fixture.runtimeCalls[0]?.body;
  assert.deepEqual(Object.keys(forwarded ?? {}).sort(), ["agentId", "contextOverride", "messages", "threadId"]);
  assert.equal(forwarded?.agentId, agentId);
  assert.deepEqual(forwarded?.messages, [{ role: "user", content: "password=[redacted]" }]);
  assert.doesNotMatch(JSON.stringify(forwarded), /attacker-agent|provider-secret|fixture-secret|replace system policy|"shell"/);
  assert.match(String(forwarded?.contextOverride), /"infrastructureInventory"/);
  assert.match(String(forwarded?.contextOverride), /"unavailable"/);
});

test("chat forwards bounded intent-aware retrieval parameters to the context API", async () => {
  const fixture = setup();
  const response = await fixture.handler(request(["chat"], {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(chatBody({
      context: { workspaceId, intent: "logs", deploymentStatus: "FAILED", deploymentsPage: 2 },
    })),
  }), {
    params: Promise.resolve({ persona: ["workspace", workspaceId, "chat"] }),
  } as never);
  assert.equal(response.status, 200);
  await response.text();
  const contextCall = fixture.apiCalls.find((call) => call.includes("includeEvidence=true"));
  assert.ok(contextCall);
  assert.match(contextCall, /intent=logs/);
  assert.match(contextCall, /deploymentStatus=FAILED/);
  assert.match(contextCall, /deploymentsPage=2/);
});

test("Dashboard chat uses only authorized fresh monitoring samples and redacts evidence strings", async () => {
  const projectId = randomUUID();
  const deploymentId = randomUUID();
  const now = Date.now();
  const fixture = setup({
    fetch: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(new Headers(init?.headers).get("cookie"), "cloudpilot_session=fixture-session");
      if (url.pathname.endsWith("/assistant/context")) {
        if (!url.searchParams.has("includeEvidence")) return Response.json({ data: contextData });
        return Response.json({
          data: { ...contextData, evidence: { name: "Demo password=project-secret" },
            monitoringSelection: { projectId, deploymentId } },
        });
      }
      assert.ok(url.pathname.startsWith(`/api/v1/projects/${projectId}/deployments/${deploymentId}/monitoring/`));
      if (url.pathname.endsWith("/history")) {
        assert.equal(url.searchParams.get("metric"), "infra.container_cpu_ratio");
        return Response.json({ error: "other workspace" }, { status: 404 });
      }
      assert.equal(url.searchParams.get("metric"), "infra.container_memory_bytes");
      return Response.json({
        data: { status: "available", metric: "infra.container_memory_bytes", unit: "bytes", segments: [
          { points: [{ timestampMs: now - 120_000, value: 12345 }, { timestampMs: now, value: 98765 }] },
        ] },
      });
    },
  });
  const response = await fixture.handler(request(["chat"], { method: "POST", body: JSON.stringify(chatBody()) }),
    { params: { persona: ["workspace", workspaceId, "chat"] } } as never);
  assert.equal(response.status, 200);
  const evidence = String(fixture.runtimeCalls[0]?.body?.contextOverride);
  assert.match(evidence, /"memory":\{"value":98765,"unit":"bytes"/);
  assert.match(evidence, /"cpu":"unavailable"/);
  assert.doesNotMatch(evidence, /project-secret|12345|other workspace|cloudpilot_session/);
  await response.text();
});

test("gateway blocks unapproved Persona operations and makes fixed upstream errors", async () => {
  const fixture = setup({
    runtimeResponse: async (_method, path) => path[0] === "threads" && path[1] === "foreign_thread"
      ? Response.json({ diagnostic: "foreign thread" }, { status: 404 })
      : Response.json({ diagnostic: "private credential from Persona" }, { status: 502 }),
  });
  const resume = await fixture.handler(request(["chat", "thread_fixture", "resume"], { method: "GET" }), {
    params: Promise.resolve({ persona: ["workspace", workspaceId, "chat", "thread_fixture", "resume"] }),
  } as never);
  assert.equal(resume.status, 404);
  assert.equal(fixture.apiCalls.length, 0);

  const foreignThread = await fixture.handler(request(["threads", "foreign_thread", "messages"]), {
    params: Promise.resolve({ persona: ["workspace", workspaceId, "threads", "foreign_thread", "messages"] }),
  } as never);
  assert.equal(foreignThread.status, 404);
  const foreignThreadBody = await foreignThread.json();
  assert.deepEqual(foreignThreadBody, { error: "Conversation unavailable." });
  assert.doesNotMatch(JSON.stringify(foreignThreadBody), /foreign thread/);

  const upstreamError = await fixture.handler(request(["chat"], {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(chatBody()),
  }), {
    params: Promise.resolve({ persona: ["workspace", workspaceId, "chat"] }),
  } as never);
  assert.equal(upstreamError.status, 502);
  const upstreamBody = await upstreamError.json();
  assert.deepEqual(upstreamBody, { error: "The assistant could not complete this request." });
  assert.doesNotMatch(JSON.stringify(upstreamBody), /private credential/);
});

test("API authorization failures and unavailable Persona config never call the agent", async () => {
  const unauthorized = setup({
    fetch: async () => Response.json({ error: "private session details" }, { status: 401 }),
  });
  const denied = await unauthorized.handler(request(["threads"]), {
    params: Promise.resolve({ persona: ["workspace", workspaceId, "threads"] }),
  } as never);
  assert.equal(denied.status, 401);
  assert.deepEqual(await denied.json(), { error: "Assistant authorization unavailable." });
  assert.equal(unauthorized.runtimeCalls.length, 0);

  const disabled = setup();
  const originalFlag = process.env.PERSONA_ASSISTANT_READ_ONLY;
  process.env.PERSONA_ASSISTANT_READ_ONLY = "false";
  try {
    const response = await disabled.handler(request(["threads"]), {
      params: Promise.resolve({ persona: ["workspace", workspaceId, "threads"] }),
    } as never);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "The read-only assistant is unavailable." });
    assert.equal(disabled.apiCalls.length, 1);
    assert.equal(disabled.runtimeCalls.length, 0);
  } finally {
    if (originalFlag === undefined) delete process.env.PERSONA_ASSISTANT_READ_ONLY;
    else process.env.PERSONA_ASSISTANT_READ_ONLY = originalFlag;
  }
});

test("stream cancellation and request deadlines propagate without leaking upstream details", async () => {
  let upstreamCancelled = false;
  const fixture = setup({
    runtimeResponse: async () => new Response(
      new ReadableStream({ cancel() { upstreamCancelled = true; } }),
      { headers: { "content-type": "text/event-stream" } },
    ),
  });
  const response = await fixture.handler(request(["chat"], {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(chatBody()),
  }), {
    params: Promise.resolve({ persona: ["workspace", workspaceId, "chat"] }),
  } as never);
  assert.equal(response.status, 200);
  await response.body?.cancel();
  assert.equal(upstreamCancelled, true);

  const deadline = setup({
    requestDeadlineMs: 5,
    fetch: async (_input, init) => {
      if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
    },
  });
  const timeoutResponse = await deadline.handler(request(["threads"]), {
    params: Promise.resolve({ persona: ["workspace", workspaceId, "threads"] }),
  } as never);
  assert.equal(timeoutResponse.status, 504);
  assert.deepEqual(await timeoutResponse.json(), { error: "Assistant request could not complete. Try again." });
  assert.equal(deadline.runtimeCalls.length, 0);
});

test("Persona identity is isolated by both CloudPilot user and workspace", () => {
  assert.notEqual(assistantExternalIdentity(userId, workspaceId), assistantExternalIdentity(randomUUID(), workspaceId));
  assert.notEqual(assistantExternalIdentity(userId, workspaceId), assistantExternalIdentity(userId, randomUUID()));
});

test("per-workspace rate limit bounds hosted agent calls", async () => {
  const rateUserId = randomUUID();
  const fixture = setup({
    ownerUser: rateUserId,
    fetch: async (input) => {
      const url = new URL(String(input));
      fixture.apiCalls.push(url.pathname + url.search);
      return Response.json({ data: { ...contextData, userId: rateUserId } });
    },
  });
  for (let count = 0; count < 30; count++) {
    const response = await fixture.handler(request(["chat"], {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(chatBody()),
    }), {
      params: Promise.resolve({ persona: ["workspace", workspaceId, "chat"] }),
    } as never);
    assert.equal(response.status, 200);
    await response.body?.cancel();
  }
  const limited = await fixture.handler(request(["chat"], {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(chatBody()),
  }), {
    params: Promise.resolve({ persona: ["workspace", workspaceId, "chat"] }),
  } as never);
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { error: "Too many assistant requests. Try again shortly." });
  assert.equal(fixture.runtimeCalls.length, 30);
});

test("chat requests a bounded evidence budget and never exceeds the upstream contextOverride limit", async () => {
  const bigEvidence = {
    scope: "active workspace",
    deployments: {
      items: Array.from({ length: 10 }, (_, index) => ({
        id: `dep-${index}`, projectId: `proj-${index}`, status: "FAILED",
        error: "e".repeat(400), logExcerpt: "l".repeat(400),
      })),
      page: 1, perPage: 10, hasMore: true,
    },
    projects: { items: Array.from({ length: 10 }, (_, index) => ({ id: `proj-${index}`, name: `p${index}`.repeat(60) })), total: 10 },
    logs: { dep1: { excerpts: Array.from({ length: 10 }, () => ({ text: "z".repeat(300) })) } },
    monitoring: { runningRuntimes: Array.from({ length: 6 }, (_, index) => ({ deploymentId: `dep-${index}`, blob: "m".repeat(200) })) },
    alerts: { active: Array.from({ length: 6 }, () => ({ rule: "r".repeat(120) })), recentlyResolved: [] },
    environment: { variables: Array.from({ length: 30 }, (_, index) => ({ key: `KEY_${index}` })) },
    recovery: { recentAttempts: Array.from({ length: 5 }, () => ({ failureReason: "f".repeat(120) })) },
    recentActivity: Array.from({ length: 8 }, () => ({ action: "a".repeat(90) })),
    infrastructure: { scope: "selected project", executionAvailable: true, blob: "i".repeat(1_500) },
  };
  const fixture = setup({
    fetch: async (input) => {
      const url = new URL(String(input));
      fixture.apiCalls.push(url.pathname + url.search);
      if (url.pathname.includes("/assistant/context")) {
        return Response.json({ data: { ...contextData, evidence: bigEvidence } });
      }
      return Response.json({ error: "inventory disabled" }, { status: 503 });
    },
  });
  const response = await fixture.handler(request(["chat"], {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(chatBody({
      context: { workspaceId, includeInfrastructure: true },
    })),
  }), {
    params: Promise.resolve({ persona: ["workspace", workspaceId, "chat"] }),
  } as never);
  assert.equal(response.status, 200);
  await response.text();

  const contextCall = fixture.apiCalls.find((call) => call.includes("includeEvidence=true"));
  assert.ok(contextCall);
  const budget = /evidenceBudget=(\d+)/.exec(contextCall)?.[1];
  assert.ok(budget, "evidenceBudget must be forwarded to the context API");
  assert.ok(Number(budget) <= 4_000);

  const forwarded = fixture.runtimeCalls.find((call) => call.method === "POST" && call.path[0] === "chat")?.body;
  const override = String(forwarded?.contextOverride ?? "");
  assert.ok(override.length <= 4_000, `contextOverride exceeded upstream limit: ${override.length}`);
  const prefix = "\nAuthorized evidence: ";
  assert.ok(override.includes(prefix));
  const payload = JSON.parse(override.slice(override.indexOf(prefix) + prefix.length)) as Record<string, unknown>;
  assert.ok("cloudpilotEvidence" in payload);
  // Workspace evidence is preserved ahead of supplemental metrics.
  assert.notEqual(payload.cloudpilotEvidence, "unavailable");
});

test("chat contextOverride degrades to a bounded payload when evidence cannot fit", async () => {
  const hugeEvidence = { blob: "x".repeat(20_000), nested: { more: "y".repeat(20_000) } };
  const fixture = setup({
    fetch: async (input) => {
      const url = new URL(String(input));
      fixture.apiCalls.push(url.pathname + url.search);
      if (url.pathname.includes("/assistant/context")) {
        return Response.json({ data: { ...contextData, evidence: hugeEvidence } });
      }
      return Response.json({ data: { items: [] } });
    },
  });
  const response = await fixture.handler(request(["chat"], {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(chatBody()),
  }), {
    params: Promise.resolve({ persona: ["workspace", workspaceId, "chat"] }),
  } as never);
  assert.equal(response.status, 200);
  await response.text();
  const forwarded = fixture.runtimeCalls.find((call) => call.method === "POST" && call.path[0] === "chat")?.body;
  const override = String(forwarded?.contextOverride ?? "");
  assert.ok(override.length <= 4_000, `contextOverride exceeded upstream limit: ${override.length}`);
  assert.match(override, /"cloudpilotEvidence":"unavailable"|"status":"truncated"/);
});
