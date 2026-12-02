import assert from "node:assert/strict";
import { once } from "node:events";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

const root = resolve(process.argv[2] ?? ".");
const { prisma } = await import(pathToFileURL(resolve(root, "packages/database/dist/index.js")));
const { createApp } = await import(pathToFileURL(resolve(root, "apps/api/dist/app.js")));
const { hashSecret } = await import(pathToFileURL(resolve(root, "apps/api/dist/services/session.service.js")));
const browserFetch = globalThis.fetch;

test("pinned OAuth route checks state and creates a scoped secure session", async (t) => {
  const userId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const workspaceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const install = (target, name, implementation) => {
    const original = target[name];
    const replacement = t.mock.fn(implementation);
    assert.ok(Reflect.set(target, name, replacement));
    t.after(() => Reflect.set(target, name, original));
    return replacement;
  };
  install(prisma.account, "findUnique", async () => ({ userId }));
  install(prisma.user, "update", async () => ({ id: userId }));
  install(prisma.workspaceMember, "findFirst", async () => ({ workspaceId }));
  install(prisma, "$transaction", async (work) => work({
    $queryRaw: async () => [],
    workspaceMember: { findFirst: async () => ({ workspaceId }) },
  }));
  const create = install(prisma.session, "create", async () => ({}));
  const gh = t.mock.method(globalThis, "fetch", async (url) => {
    if (url === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "fixture-access-token" });
    if (url === "https://api.github.com/user") return Response.json({ id: 123, login: "fixture", email: "fixture@example.test" });
    throw new Error("Unexpected outbound fixture request");
  });

  const server = createApp().listen(0, "127.0.0.1");
  t.after(() => new Promise((done) => server.close(done)));
  await once(server, "listening");
  const auth = `http://127.0.0.1:${server.address().port}/api/v1/auth`;
  for (const path of ["login", "register"]) {
    const response = await browserFetch(`${auth}/${path}`, {
      method: "POST", headers: { origin: process.env.CORS_ORIGIN, "content-type": "application/json" }, body: "{}",
    });
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("access-control-allow-origin"), process.env.CORS_ORIGIN);
    assert.equal(response.headers.get("access-control-allow-credentials"), "true");
  }
  const forbidden = await browserFetch(`${auth}/login`, { method: "POST", headers: { origin: "https://foreign.example.test" } });
  assert.equal(forbidden.status, 403);
  const origin = `${auth}/github`;
  const start = await browserFetch(`${origin}/start`, { redirect: "manual" });
  assert.equal(start.status, 302);
  const location = new URL(start.headers.get("location"));
  assert.equal(location.origin, "https://github.com");
  assert.equal(location.searchParams.get("redirect_uri"), process.env.GITHUB_CALLBACK_URL);
  const state = location.searchParams.get("state");
  assert.ok(state);
  const [stateCookie] = start.headers.getSetCookie();
  assert.match(stateCookie, /^cloudpilot_oauth_state=.*HttpOnly; Secure; SameSite=Lax$/);
  const cookie = stateCookie.split(";")[0];

  const callback = (value) => browserFetch(`${origin}/callback?code=fixture-code&state=${value}`, {
    redirect: "manual", headers: { cookie },
  });
  const invalid = await callback("incorrect");
  assert.equal(invalid.headers.get("location"), `${process.env.CORS_ORIGIN}/login?oauth_error=invalid_state`);
  assert.equal(gh.mock.callCount(), 0);
  const valid = await callback(state);
  assert.equal(valid.headers.get("location"), `${process.env.CORS_ORIGIN}/dashboard`);
  assert.equal(gh.mock.callCount(), 2);
  const cookies = valid.headers.getSetCookie();
  const session = cookies.find((value) => value.startsWith("cloudpilot_session="));
  const csrf = cookies.find((value) => value.startsWith("cloudpilot_csrf="));
  assert.match(session, /HttpOnly; Secure; SameSite=Lax$/);
  assert.match(csrf, /Secure; SameSite=Lax$/);
  assert.doesNotMatch(csrf, /HttpOnly/);
  const secret = session.split(";")[0].split("=")[1];
  assert.equal(create.mock.callCount(), 1);
  const data = create.mock.calls[0].arguments[0].data;
  assert.equal(data.tokenHash, hashSecret(secret));
  assert.equal(data.activeWorkspaceId, workspaceId);
});
