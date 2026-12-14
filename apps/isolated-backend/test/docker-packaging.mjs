// Docker image packaging regression test for the isolated backend.
// Builds the production image (or reuses ISOLATED_BACKEND_IMAGE) and
// verifies the verified-artifact Python verifiers are present at the
// exact runtime paths, byte-identical to the committed sources, and
// readable by the non-root runtime user.
//
// Usage: node test/docker-packaging.mjs
// Env:   ISOLATED_BACKEND_IMAGE  reuse an existing image (skip build)
//        PACKAGING_TEST_TAG      image tag when building (default below)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const appDir = join(here, "..");
const tag = process.env.PACKAGING_TEST_TAG ?? "cloudpilot-isolated-backend:packaging-test";

const VERIFIERS = [
  "verify-image-archive.py",
  "verified-artifact-stream.py",
  "sealed-artifact.py",
];

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", ...opts });
}

function docker(args, opts = {}) {
  return sh("docker", args, opts);
}

function fail(message) {
  console.error(`PACKAGING TEST FAILED: ${message}`);
  process.exit(1);
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// 1. Build the image unless one was provided.
if (!process.env.ISOLATED_BACKEND_IMAGE) {
  console.log(`Building ${tag} from repository root...`);
  const revision = sh("git", ["rev-parse", "HEAD"], { cwd: repoRoot }).trim();
  docker([
    "build",
    "-f", "apps/isolated-backend/Dockerfile",
    "--build-arg", `SOURCE_REVISION=${revision}`,
    "-t", tag,
    ".",
  ], { cwd: repoRoot, stdio: "inherit" });
}
const image = process.env.ISOLATED_BACKEND_IMAGE ?? tag;
const labels = JSON.parse(docker(["image", "inspect", "--format", "{{json .Config.Labels}}", image]));
const expectedRevision = process.env.EXPECTED_SOURCE_REVISION;
if (labels["org.opencontainers.image.source"] !== "https://github.com/raziquehasan/CloudPilot" ||
    !/^[a-f0-9]{40}$/.test(labels["org.opencontainers.image.revision"] ?? "") ||
    (expectedRevision && labels["org.opencontainers.image.revision"] !== expectedRevision)) {
  fail("missing CloudPilot source or revision metadata");
}

// Helper: run a shell command inside the image as the runtime user.
function inImage(shellCmd) {
  return docker(["run", "--rm", "--entrypoint", "sh", image, "-c", shellCmd]).trim();
}

// 2. Runtime user must be non-root.
const uid = inImage("id -u");
if (uid === "0") fail("image runs as root (uid 0)");
console.log(`runtime uid: ${uid}`);

// 3. Each verifier must exist, be a non-empty regular file, be readable,
//    and match the committed source SHA256 byte-for-byte.
for (const name of VERIFIERS) {
  const imagePath = `/app/apps/isolated-backend/src/${name}`;
  const localPath = join(appDir, "src", name);
  const localSha = sha256File(localPath);

  const stat = inImage(
    `p=${imagePath}; test -f "$p" && test -s "$p" && test -r "$p" && echo OK || echo MISSING`,
  );
  if (stat !== "OK") fail(`${imagePath} missing, empty or unreadable`);

  const imageSha = inImage(`sha256sum ${imagePath}`).split(/\s+/)[0];
  if (imageSha !== localSha) {
    fail(`${imagePath} sha256 ${imageSha} != source ${localSha}`);
  }
  console.log(`${name}: present, non-empty, sha256 ${localSha.slice(0, 12)}…`);
}

// 4. Compiled JavaScript entrypoint and python3 must exist.
const entry = inImage("test -f /app/apps/isolated-backend/dist/index.js && echo OK || echo MISSING");
if (entry !== "OK") fail("compiled entrypoint /app/apps/isolated-backend/dist/index.js missing");
const pyVer = inImage("python3 --version");
if (!/^Python 3\./.test(pyVer)) fail(`python3 unavailable: ${pyVer}`);
console.log(`entrypoint: OK; ${pyVer}`);

// 5. The stream helper resolves next to the archive verifier.
const streamHelper = inImage(
  "test -f /app/apps/isolated-backend/src/verified-artifact-stream.py && echo OK || echo MISSING",
);
if (streamHelper !== "OK") fail("verified-artifact-stream.py missing (resolved via dirname of verifierPath)");

console.log("PACKAGING TEST PASSED");
