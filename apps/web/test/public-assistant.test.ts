import assert from "node:assert/strict";
import { test } from "node:test";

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

