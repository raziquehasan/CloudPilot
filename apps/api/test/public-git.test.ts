import assert from "node:assert/strict";
import test from "node:test";
import { getPublicGitRepository, parsePublicGitUrl, publicGitBranch, publicGitTrustPolicyId, publicGitTrustedExecutionAllowed } from "@cloudpilot/queue";

const main = "a".repeat(40);
const older = "b".repeat(40);
const outside = "c".repeat(40);
const repository = {
  id: 817,
  full_name: "Fixture-Org/Examples",
  default_branch: "main",
  visibility: "public",
  private: false,
  archived: false,
  language: "JavaScript",
  owner: { type: "Organization" },
};

test("public Git accepts GitHub user and organization URLs and rejects extra URL components", () => {
  assert.equal(parsePublicGitUrl("https://github.com/some-user/example").fullName, "some-user/example");
  assert.equal(parsePublicGitUrl("HTTPS://GITHUB.COM/Fixture-Org/Examples.git/").canonicalUrl,
    "https://github.com/Fixture-Org/Examples");
  for (const url of [
    "github.com/a/b", "http://github.com/a/b", "git@github.com:a/b", "C:/a/b", "file:///tmp/a",
    "https://example.org/a/b", "https://github.com.evil.example/a/b", "https://github.com./a/b",
    "https://github.com@localhost/a/b", "https://name:password@github.com/a/b", "https://github.com:443/a/b",
    "https://github.com:8443/a/b", "https://github.com/a/b?x", "https://github.com/a/b#",
    "https://github.com/a/b/extra", "https://github.com/a/%2e%2e", "https://github.com/a/../b",
    "https://github.com/a/b;cmd", "https://github.com/a/b%20", "https://github.com/a\\b",
  ]) assert.throws(() => parsePublicGitUrl(url), { name: "PublicGitError" }, url);
  assert.ok(publicGitBranch.safeParse("release/v1").success);
  for (const branch of ["-bad", "a/../b", "main^{}", "a.lock/b", "/main", "a\\b", "@", "a b"]) {
    assert.equal(publicGitBranch.safeParse(branch).success, false, branch);
  }
});

test("public source identity is anonymous, fixed-origin, and verified against GitHub's stable ID", async () => {
  const calls: string[] = [];
  const response = (body: unknown, init?: ResponseInit): typeof fetch => async (url, options) => {
    calls.push(String(url));
    assert.equal(options?.redirect, "manual");
    assert.equal(options?.credentials, "omit");
    assert.equal(new Headers(options?.headers).has("Authorization"), false);
    return Response.json(body, init);
  };
  const fetchImpl = response(repository);
  const valid = await getPublicGitRepository("fixture-org/examples", { expectedId: "817", fetchImpl });
  assert.equal(valid.canonicalUrl, "https://github.com/Fixture-Org/Examples");
  assert.equal(valid.ownerType, "Organization");
  await assert.rejects(getPublicGitRepository(valid.fullName, { expectedId: "818", fetchImpl }), { code: "REPOSITORY_CHANGED" });
  await assert.rejects(getPublicGitRepository(valid.fullName, { fetchImpl: response({ ...repository, full_name: "Other/Examples" }) }), { code: "REPOSITORY_CHANGED" });
  await assert.rejects(getPublicGitRepository(valid.fullName, { fetchImpl: response({ ...repository, private: true }) }), { code: "REPOSITORY_ACCESS_DENIED" });
  await assert.rejects(getPublicGitRepository(valid.fullName, { fetchImpl: response(null, { status: 404 }) }), { code: "REPOSITORY_NOT_FOUND" });
  await assert.rejects(getPublicGitRepository(valid.fullName, { fetchImpl: response(null, { status: 301, headers: { location: "https://example.invalid" } }) }), { code: "REPOSITORY_MOVED" });
  await assert.rejects(getPublicGitRepository(valid.fullName, { fetchImpl: response(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } }) }), { code: "GITHUB_RATE_LIMITED" });
  await assert.rejects(getPublicGitRepository(valid.fullName, { fetchImpl: response(null, { status: 503 }) }), { code: "GITHUB_UNAVAILABLE" });
  assert.ok(calls.every((url) => url.toLowerCase() === "https://api.github.com/repos/fixture-org/examples"));
});

test("public execution requires the disabled-by-default gate, repository name, and stable GitHub ID", () => {
  const source = { fullName: "Fixture-Org/Examples", id: "817", archived: false };
  const config = { enabled: true, trustedRepositories: ["fixture-org/examples"], trustedRepositoryIds: ["817"] };
  assert.equal(publicGitTrustedExecutionAllowed(source, config), true);
  for (const denied of [
    { ...config, enabled: false }, { ...config, trustedRepositories: [] }, { ...config, trustedRepositoryIds: ["818"] },
  ]) assert.equal(publicGitTrustedExecutionAllowed(source, denied), false);
  assert.equal(publicGitTrustedExecutionAllowed({ ...source, archived: true }, config), false);
  assert.equal(publicGitTrustPolicyId(config), publicGitTrustPolicyId({
    trustedRepositories: ["FIXTURE-ORG/Examples", "fixture-org/examples"], trustedRepositoryIds: ["817", "817"],
  }));
  assert.notEqual(publicGitTrustPolicyId(config), publicGitTrustPolicyId({ ...config, trustedRepositoryIds: ["818"] }));
});

test("public preview and deployment resolve branches and commits with shared framework detection", async (t) => {
  process.env.DATABASE_URL ??= "postgresql://fixture:fixture@127.0.0.1:1/fixture";
  process.env.REDIS_URL ??= "redis://127.0.0.1:1";
  const { previewPublicRepository, resolvePublicGitCommit } = await import("../src/services/public-git.service.js");
  const branch = { name: "main", commit: { sha: main } };
  const entry = (sha: string) => ({ sha, commit: { message: "Fixture change\nFull message" } });
  let empty = false;
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(new Headers(init.headers).has("authorization"), false);
    const endpoint = url.pathname.slice("/repos/Fixture-Org/Examples".length);
    if (endpoint === "") return Response.json(repository);
    if (endpoint === "/branches") return Response.json(empty ? [] : [branch]);
    if (endpoint === "/branches/main" && !empty) return Response.json(branch);
    if (endpoint.startsWith("/branches/")) return Response.json({}, { status: 404 });
    if (endpoint === "/commits") return Response.json(url.searchParams.get("sha") === main ? [entry(main), entry(older)] : [entry(older)]);
    if (endpoint === `/compare/${older}...${main}`) return Response.json({ status: "ahead", merge_base_commit: { sha: older } });
    if (endpoint === `/compare/${outside}...${main}`) return Response.json({ status: "diverged", merge_base_commit: { sha: older } });
    if (endpoint === `/git/trees/${main}`) return Response.json({ tree: [{ path: "Dockerfile", type: "blob" }], truncated: false });
    assert.fail(`Unexpected GitHub API call ${url.pathname}`);
  });
  const source = await getPublicGitRepository(repository.full_name);
  const preview = await previewPublicRepository(source, { page: 1 });
  assert.equal(preview.commitSha, main);
  assert.equal(preview.framework, "dockerfile");
  assert.deepEqual(preview.commits.map((commit) => commit.sha), [main, older]);
  assert.equal((await resolvePublicGitCommit(source, "main", older)).sha, older);
  await assert.rejects(resolvePublicGitCommit(source, "main", outside), { code: "COMMIT_NOT_FOUND" });
  await assert.rejects(resolvePublicGitCommit(source, "missing", null), { code: "BRANCH_NOT_FOUND" });
  empty = true;
  await assert.rejects(previewPublicRepository(source, { page: 1 }), { code: "REPOSITORY_EMPTY" });
});
