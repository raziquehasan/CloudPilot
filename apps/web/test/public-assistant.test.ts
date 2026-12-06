import assert from "node:assert/strict";
import { test } from "node:test";
import { createPublicGateway } from "../lib/persona/public-gateway";
import { GUEST_COOKIE } from "../lib/persona/public-session";

test("public Persona routes stay closed with credentials configured", async (t) => {
  const fixtureEnv = {
    PERSONA_BASE_URL: "https://persona.example.test",
    PERSONA_CREDENTIAL: "fixture-credential",
    PERSONA_PUBLIC_AGENT_ID: "fixture-public",
    NEXT_PUBLIC_PERSONA_PUBLIC_AGENT_ID: "fixture-public",
  };
  for (const [name, value] of Object.entries(fixtureEnv)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }

  const denyNetwork = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("A disabled public route must not call an upstream service");
  });
  const handlers: Record<string, unknown> =
    await import("../app/api/persona/public/[[...persona]]/route");

  const paths = ["", "/chat", "/threads/other-guest/messages", "/workspace/foreign/threads",
    "/deployments", "/shell", "/credentials", "/nested/chat"];
  for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    for (const path of paths) {
      const request = new Request(`https://cloudpilot.example.test/api/persona/public${path}`, {
        method,
        headers: {
          Cookie: "cloudpilot_session=workspace-fixture; cloudpilot_guest=invalid-signature",
          Origin: "https://untrusted.example.test",
          "X-Forwarded-For": "203.0.113.20",
        },
      });
      const response = await (handlers[method] as (req: Request) => Response | Promise<Response>)(request);
      assert.equal(response.status, 404, `${method} ${path}`);
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.equal(response.headers.get("Set-Cookie"), null);
      assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
      assert.equal(response.body, null);
    }
  }

  const readBody = t.mock.fn(() => { throw new Error("Public chat is disabled before reading a body"); });
  const body = new ReadableStream({ pull: readBody }, { highWaterMark: 0 });
  const request = new Request("https://cloudpilot.example.test/api/persona/public/chat", {
    method: "POST", body, duplex: "half",
  } as RequestInit & { duplex: "half" });
  assert.equal((await (handlers.POST as (req: Request) => Response | Promise<Response>)(request)).status, 404);
  assert.equal(readBody.mock.callCount(), 0);
  assert.equal(denyNetwork.mock.callCount(), 0);
});

test("enabled guest chat uses the real Persona adapter with a separate pinned agent and scoped cookie", async (t) => {
  const approval = {
    agentId: "public-agent", baseUrl: "https://persona.example.test", version: 3, versionId: "version-three",
    projectId: "public-project", credentialId: "public-key", credential: "public-key.fixture",
    snapshotSha256: "a".repeat(64), reviewReference: "public-review", sessionSecret: "b".repeat(64),
    redisUrl: "redis://fixture.invalid",
  };
  const origin = "https://getcloudpilot.in";
  const recorded: Array<{ path: string; headers: Headers; body: Record<string, unknown> }> = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const headers = new Headers(init?.headers);
    assert.equal(init?.redirect, "error");
    recorded.push({ path, headers, body: JSON.parse(String(init?.body)) });
    if (path.endsWith("/threads")) return Response.json({ data: { _id: "public-thread" } }, { status: 201 });
    assert.equal(path, "/api/v1/developer/agui");
    return new Response([
      'data: {"type":"RUN_STARTED","runId":"fixture-run","threadId":"public-thread"}',
      'data: {"type":"TOOL_CALL_CHUNK","toolCallId":"hidden-tool","delta":"private-tool-data"}',
      'data: {"type":"TEXT_MESSAGE_CHUNK","messageId":"m","delta":"CloudPilot helps deploy apps."}',
      'data: {"type":"RUN_ERROR","message":"private upstream diagnostic"}',
      "",
    ].join("\n\n"), { headers: { "content-type": "text/event-stream" } });
  });
  const threads = new Map<string, string>();
  const rateKeys: string[] = [];
  let globalState: "allowed" | "limited" | "unavailable" = "allowed";
  const gateway = createPublicGateway({
    approve: () => approval,
    rateLimit: async (url, identity) => { assert.equal(url, approval.redisUrl); rateKeys.push(identity); return globalState; },
    registerThread: async (_url, agent, identity, thread) => { threads.set(`${agent}:${thread}`, identity); },
    ownsThread: async (_url, agent, identity, thread) => threads.get(`${agent}:${thread}`) === identity,
  });
  const send = (path: string, method: string, body?: object, cookie?: string, requestOrigin = origin) => gateway(
    new Request(`${origin}/api/persona/public/${path}?agentVersion=99`, {
      method, body: body ? JSON.stringify(body) : undefined,
      headers: { origin: requestOrigin, cookie: cookie ?? "", authorization: "Bearer workspace-secret" },
    }), { params: { persona: path.split("/") } },
  );
  assert.equal((await send("threads", "POST", { agentId: approval.agentId })).status, 401);
  assert.equal((await send("agents", "GET", undefined, undefined, "https://other.test")).status, 403);
  assert.equal((await send("threads/foreign", "GET")).status, 404);
  const discover = await send("agents", "GET");
  const cookie = discover.headers.get("set-cookie") ?? "";
  assert.match(cookie, new RegExp(`^${GUEST_COOKIE}=`));
  assert.match(cookie, /Path=\/api\/persona\/public; HttpOnly; SameSite=Strict/);
  assert.equal(discover.headers.get("Cache-Control"), "no-store");
  assert.equal((await discover.json()).items[0].id, approval.agentId);
  const session = cookie.split(";")[0];
  const secondSession = (await send("agents", "GET")).headers.get("Set-Cookie")?.split(";")[0];
  assert.equal((await send("threads", "POST", { agentId: "dashboard-agent" }, session)).status, 400);
  const created = await send("threads", "POST", { agentId: approval.agentId, workspaceId: "private-workspace" }, session);
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), { data: { _id: "public-thread", id: "public-thread" } });
  const body = {
    agentId: approval.agentId, threadId: "public-thread", agentVersion: 99, environment: "development",
    messages: [{ role: "user", content: "password=private-prompt" }],
    context: { workspaceId: "private-workspace" }, tools: ["shell"], attachments: ["secret"],
  };
  assert.equal((await send("chat", "POST", body, secondSession)).status, 404);
  assert.equal((await send("chat", "POST", body, session + "forged")).status, 401);
  assert.equal((await send("chat", "POST", { ...body, resume: {} }, session)).status, 400);
  const chat = await send("chat", "POST", body, session);
  assert.equal(chat.status, 200);
  const output = await chat.text();
  assert.doesNotMatch(output, /CloudPilot helps deploy apps/);
  assert.match(output, /could not complete/);
  assert.doesNotMatch(output, /private-tool-data|private upstream diagnostic/);
  assert.deepEqual(recorded.map(call => call.path), ["/api/v1/developer/threads", "/api/v1/developer/agui"]);
  assert.deepEqual(recorded[0].body, { agentId: approval.agentId });
  assert.equal(recorded[1].headers.get("x-persona-agent-version"), "3");
  assert.equal(recorded[1].headers.get("x-persona-environment"), null);
  assert.match(recorded[1].headers.get("x-persona-external-user-id") ?? "", /^guest:/);
  assert.equal(recorded[1].headers.get("x-persona-external-user-id"), recorded[0].headers.get("x-persona-external-user-id"));
  assert.doesNotMatch(JSON.stringify(recorded[1].body), /private-prompt|private-workspace|shell/);
  assert.match(JSON.stringify(recorded[1].body), /password=\[redacted\]/);
  assert.ok(rateKeys.includes("global") && rateKeys.some(key => key.startsWith("guest:")));
  globalState = "limited";
  assert.equal((await send("chat", "POST", body, session)).status, 429);
  globalState = "unavailable";
  assert.equal((await send("agents", "GET")).status, 503);
  assert.equal(recorded.length, 2);
});

