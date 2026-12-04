import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import test from "node:test";

const origin = "https://getcloudpilot.in";
const oauthPath = "/api/v1/auth/github";

test("public API requires the canonical write origin and host-prefixed session and OAuth cookies", async (t) => {
  Object.assign(process.env, {
    NODE_ENV: "production",
    PUBLIC_EDGE_ENABLED: "true",
    HOST: "127.0.0.1",
    PORT: "8101",
    API_VERSION: "v1",
    CORS_ORIGIN: origin,
    AUTH_SECRET: "isolated-fixture-only-secret-for-public-edge",
    GITHUB_CLIENT_ID: "isolated-client",
    GITHUB_CLIENT_SECRET: "isolated-secret",
    GITHUB_CALLBACK_URL: `${origin}${oauthPath}/callback`,
    GITHUB_INSTALLATION_OAUTH_CALLBACK_URL: `${origin}/api/v1/github/installations/authorize/callback`,
    DATABASE_URL: "postgresql://fixture:fixture@127.0.0.1:1/fixture",
    REDIS_URL: "redis://127.0.0.1:1",
    LOG_LEVEL: "silent",
    AWS_INVENTORY_ENABLED: "false",
    METRICS_ENABLED: "false",
  });
  const { createApp } = await import("../src/app.js");
  const { hashSecret } = await import("../src/services/session.service.js");
  const { prisma } = await import("@cloudpilot/database");
  assert.ok(Reflect.set(prisma.session, "findUnique", async () => ({
    id: "session", userId: "user", csrfHash: hashSecret("csrf-fixture"),
    expiresAt: new Date(Date.now() + 60_000), revokedAt: null,
  })));
  const revoke = t.mock.fn(async () => ({ count: 1 }));
  assert.ok(Reflect.set(prisma.session, "updateMany", revoke));

  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const local = `http://127.0.0.1:${address.port}`;
  const request = globalThis.fetch;

  for (const headers of [{}, { Origin: "https://tenant.example.com" }]) {
    const rejected = await request(`${local}/api/v1/auth/logout`, { method: "POST", headers: new Headers(headers) });
    assert.equal(rejected.status, 403);
  }

  const logout = (cookie: string, token: string) => request(`${local}/api/v1/auth/logout`, {
    method: "POST", headers: { Origin: origin, Cookie: cookie, "X-CSRF-Token": token },
  });
  assert.equal((await logout("cloudpilot_session=token; cloudpilot_csrf=csrf-fixture", "csrf-fixture")).status, 401);
  const cookie = "__Host-cloudpilot_session=token; __Host-cloudpilot_csrf=csrf-fixture";
  assert.equal((await logout(cookie, "wrong")).status, 403);
  const accepted = await logout(cookie, "csrf-fixture");
  assert.equal(accepted.status, 204);
  assert.equal(accepted.headers.get("access-control-allow-origin"), origin);
  assert.equal(accepted.headers.get("cache-control"), "private, no-store");
  const [sessionSet, csrfSet] = accepted.headers.getSetCookie();
  assert.match(sessionSet, /^__Host-cloudpilot_session=;/);
  assert.match(sessionSet, /; HttpOnly/);
  assert.match(csrfSet, /^__Host-cloudpilot_csrf=;/);
  assert.doesNotMatch(csrfSet, /; HttpOnly/);
  for (const entry of [sessionSet, csrfSet]) {
    assert.match(entry, /; Secure; SameSite=Lax/);
    assert.match(entry, /; Path=\//);
    assert.doesNotMatch(entry, /; Domain=/i);
  }
  assert.equal(revoke.mock.callCount(), 1);

  const start = await request(`${local}${oauthPath}/start`, { redirect: "manual" });
  const authorization = new URL(start.headers.get("location")!);
  const state = authorization.searchParams.get("state");
  const stateCookie = start.headers.getSetCookie()[0];
  assert.equal(authorization.searchParams.get("redirect_uri"), `${origin}${oauthPath}/callback`);
  assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
  assert.match(stateCookie, /^__Host-cloudpilot_oauth_state=/);
  assert.match(stateCookie, /; HttpOnly; Secure; SameSite=Lax/);
  const callback = (value: string) => request(`${local}${oauthPath}/callback?code=fixture&state=${value}`, {
    headers: { Cookie: stateCookie.split(";")[0] }, redirect: "manual",
  });
  assert.ok(Reflect.set(prisma.account, "findUnique", async () => ({ userId: "user" })));
  assert.ok(Reflect.set(prisma.user, "update", async () => ({ id: "user" })));
  const membership = { workspaceId: "workspace" };
  assert.ok(Reflect.set(prisma.workspaceMember, "findFirst", async () => membership));
  assert.ok(Reflect.set(prisma, "$transaction", async (work: (tx: object) => unknown) => work({
    $queryRaw: async () => [], workspaceMember: { findFirst: async () => membership },
  })));
  const createSession = t.mock.fn(async () => ({}));
  assert.ok(Reflect.set(prisma.session, "create", createSession));
  const providerFetch = t.mock.method(globalThis, "fetch", async (url: unknown, _options: RequestInit) => {
    if (url === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "fixture-token" });
    if (url === "https://api.github.com/user") return Response.json({ id: 123, login: "fixture", email: "public@example.test" });
    if (url === "https://api.github.com/user/emails") return Response.json([
      { email: "verified@example.test", primary: true, verified: true },
    ]);
    return Response.json({}, { status: 404 });
  });
  assert.match((await callback("mismatch")).headers.get("location")!, /invalid_state$/);
  assert.equal(providerFetch.mock.callCount(), 0);
  const signedIn = await callback(state!);
  assert.equal(signedIn.headers.get("location"), `${origin}/dashboard`);
  assert.deepEqual(providerFetch.mock.calls.map(({ arguments: [url] }) => url), [
    "https://github.com/login/oauth/access_token", "https://api.github.com/user", "https://api.github.com/user/emails",
  ]);
  const body = JSON.parse(String(providerFetch.mock.calls[0].arguments[1].body));
  assert.equal(createHash("sha256").update(body.code_verifier).digest("base64url"), authorization.searchParams.get("code_challenge"));
  assert.equal(createSession.mock.callCount(), 1);
  assert.match(signedIn.headers.getSetCookie().find((value) => value.startsWith("__Host-cloudpilot_session="))!,
    /; HttpOnly; Secure; SameSite=Lax$/);
});
