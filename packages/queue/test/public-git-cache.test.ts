import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { publicGitRequest } from "../src/contracts/public-git.js";

const responseSchema = z.object({ revision: z.number() });

test("a stale validator triggers one uncached lookup and never supplies the old body", async t => {
  const path = "/repos/fixture/validator";
  const responses = [
    Response.json({ revision: 1 }, { headers: { etag: '"first"' } }),
    new Response(null, { status: 304, headers: { etag: '"different"' } }),
    Response.json({ revision: 2 }, { headers: { etag: '"second"' } }),
    new Response(null, { status: 304, headers: { etag: '"second"' } }),
  ];
  const validators: Array<string | null> = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.get("cache-control"), "no-cache");
    validators.push(headers.get("if-none-match"));
    const response = responses.shift();
    assert.ok(response);
    return response;
  });

  assert.equal((await publicGitRequest(path, responseSchema)).data.revision, 1);
  assert.equal((await publicGitRequest(path, responseSchema)).data.revision, 2);
  assert.equal((await publicGitRequest(path, responseSchema)).data.revision, 2);
  assert.deepEqual(validators, [null, '"first"', null, '"second"']);
});

test("cancelling one caller leaves another caller's shared GitHub request available", async t => {
  const path = "/repos/fixture/cancellation";
  const deferred = Promise.withResolvers<Response>();
  const upstream = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    init.signal?.addEventListener("abort", () => deferred.reject(init.signal?.reason), { once: true });
    return deferred.promise;
  });
  const caller = new AbortController();
  const cancelled = publicGitRequest(path, responseSchema, { signal: caller.signal });
  const other = publicGitRequest(path, responseSchema);
  caller.abort();

  await assert.rejects(cancelled, { code: "GITHUB_UNAVAILABLE" });
  deferred.resolve(Response.json({ revision: 1 }));
  assert.equal((await other).data.revision, 1);
  assert.equal(upstream.mock.callCount(), 1);
});
