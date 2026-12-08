import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Runs the real Python verifier behavioral suite
 * (test/test_python_verifiers.py) when a Linux-capable
 * python3 with fcntl is available. The verifiers are
 * Linux-only (memfd seals); on hosts without fcntl this
 * test skips rather than pretending coverage.
 */

function pythonWithFcntl(): string | null {
  for (const candidate of ["python3", "python"]) {
    try {
      execFileSync(candidate, ["-c", "import fcntl"], {
        stdio: "ignore",
        timeout: 10_000,
      });
      return candidate;
    } catch {
      // try next candidate
    }
  }
  return null;
}

test("python verifier behavioral suite", (t) => {
  const python = pythonWithFcntl();
  if (!python) {
    t.skip("no python3 with fcntl available (Linux-only verifiers)");
    return;
  }

  const result = spawnSync(
    python,
    [
      "-m",
      "unittest",
      "discover",
      "-s",
      "test",
      "-p",
      "test_*.py",
      "-v",
    ],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      encoding: "utf8",
      timeout: 300_000,
    },
  );

  assert.equal(
    result.status,
    0,
    `python verifier suite failed:\n${result.stdout}\n${result.stderr}`,
  );
});
