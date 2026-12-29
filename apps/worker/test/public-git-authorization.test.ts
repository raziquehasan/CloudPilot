import assert from "node:assert/strict";
import test from "node:test";
import type { Job } from "bullmq";
import type { QueueJob } from "@cloudpilot/queue";

test("public Git worker authorization is dynamic and propagates rate-limit reset guidance", async (t) => {
  process.env.DATABASE_URL ??= "postgresql://fixture:fixture@127.0.0.1:1/fixture";
  process.env.REDIS_URL ??= "redis://127.0.0.1:1";
  Object.assign(process.env, {
    PUBLIC_GIT_TRUSTED_EXECUTION_ENABLED: "true",
    ISOLATED_TRUSTED_EXECUTION_ENABLED: "true",
    BUILD_EXECUTOR: "isolated",
    RUNTIME_EXECUTOR: "isolated",
    ISOLATED_BACKEND_ID: "fixture-backend",
    ISOLATED_BUILD_BACKEND_URL: "http://127.0.0.1:1",
    ISOLATED_RUNTIME_BACKEND_URL: "http://127.0.0.1:1",
    ISOLATED_BUILD_BACKEND_TOKEN: "fixture-build-token",
    ISOLATED_RUNTIME_BACKEND_TOKEN: "fixture-runtime-token",
    ISOLATED_RUNTIME_HOST: "10.1.2.3",
  });
  const { publicGitWorkerAllowed, verifyWorkerPublicGitSource } = await import("../src/authorization/public-git-authorization.js");

  // Any valid public repository identity is allowed; there are
  // no per-repository or per-project allowlists.
  assert.equal(publicGitWorkerAllowed({ fullName: "never-seen-before/app", externalId: "123456789", isArchived: false }), true);
  assert.equal(publicGitWorkerAllowed({ fullName: "never-seen-before/app", externalId: "123456789", isArchived: true }), false);
  assert.equal(publicGitWorkerAllowed({ fullName: null, externalId: "123456789", isArchived: false }), false);
  assert.equal(publicGitWorkerAllowed({ fullName: "never-seen-before/app", externalId: "0", isArchived: false }), false);
  assert.equal(publicGitWorkerAllowed({ fullName: "not a repo", externalId: "123456789", isArchived: false }), false);

  const source = { fullName: "fixture-org/probe", externalId: "991", isArchived: false };
  const limited = async () => new Response("rate limited", { status: 429, headers: { "retry-after": "90" } });
  await assert.rejects(
    verifyWorkerPublicGitSource(source, { fetchImpl: limited as typeof fetch }),
    (error: unknown) => {
      const failure = error as { name?: string; code?: string; retryable?: boolean; retryAfterMs?: number };
      assert.equal(failure.name, "SourcePreparationError");
      assert.equal(failure.code, "GITHUB_RATE_LIMITED");
      assert.equal(failure.retryable, true);
      assert.ok(typeof failure.retryAfterMs === "number" && failure.retryAfterMs > 80_000 && failure.retryAfterMs <= 90_000);
      return true;
    },
  );

  // A private or missing repository remains a permanent denial.
  const denied = async () => new Response("not found", { status: 404 });
  await assert.rejects(
    verifyWorkerPublicGitSource(source, { fetchImpl: denied as typeof fetch }),
    (error: unknown) => {
      const failure = error as { code?: string; retryable?: boolean };
      assert.equal(failure.code, "REPOSITORY_ACCESS_DENIED");
      assert.equal(failure.retryable, false);
      return true;
    },
  );
  t.after(() => {
    delete process.env.PUBLIC_GIT_TRUSTED_EXECUTION_ENABLED;
    delete process.env.ISOLATED_TRUSTED_EXECUTION_ENABLED;
    delete process.env.BUILD_EXECUTOR;
    delete process.env.RUNTIME_EXECUTOR;
  });
});

test("retry deferral moves the job to the delayed set within a bounded window", async (t) => {
  const { deferJobForRetry, retryDeferralAvailable, RETRY_DEFERRAL_MAX_WINDOW_MS } = await import("../src/processors/retry-deferral.js");
  const { TransientJobError } = await import("@cloudpilot/queue");
  const { DelayedError } = await import("bullmq");

  const moved: { timestamp: number; token: string | undefined }[] = [];
  const job = {
    timestamp: Date.now(),
    moveToDelayed: async (timestamp: number, token?: string) => {
      moved.push({ timestamp, token });
    },
  } as unknown as Job<QueueJob>;

  await assert.rejects(
    deferJobForRetry(job, "worker-token", 60_000, "test"),
    (error: unknown) => error instanceof DelayedError,
  );
  assert.equal(moved.length, 1);
  assert.equal(moved[0]?.token, "worker-token");
  assert.ok(moved[0]!.timestamp > Date.now() + 50_000 && moved[0]!.timestamp <= Date.now() + 70_000);

  // Missing token falls back to the standard bounded retry.
  await assert.rejects(deferJobForRetry(job, undefined, 60_000, "test"), TransientJobError);

  // An exhausted deferral window also falls back.
  const staleJob = { timestamp: Date.now() - RETRY_DEFERRAL_MAX_WINDOW_MS - 1, moveToDelayed: async () => {} } as unknown as Job<QueueJob>;
  await assert.rejects(deferJobForRetry(staleJob, "worker-token", 60_000, "test"), TransientJobError);

  // Eligibility is side-effect free and mirrors the deferral checks so
  // callers can honor the ordinary retry budget when deferral is impossible.
  assert.equal(retryDeferralAvailable(job, "worker-token"), true);
  assert.equal(retryDeferralAvailable(job, undefined), false);
  assert.equal(retryDeferralAvailable(staleJob, "worker-token"), false);
});
