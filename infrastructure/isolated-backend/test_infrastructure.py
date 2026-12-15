#!/usr/bin/env python3
"""Static regression tests for the isolated-backend
infrastructure templates. CI-safe: validates file
contents and safety invariants without a host."""

import re
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent


def read(name):
    return (HERE / name).read_text(encoding="utf-8")


class TestRunscWrapper(unittest.TestCase):
    def test_wrapper_disables_overlay_and_execs_runsc(self):
        body = read("runsc-buildkit-wrapper.sh")
        self.assertIn("--overlay2=none", body)
        self.assertIn("exec /usr/local/bin/runsc", body)
        self.assertNotIn("host network", body.lower())


class TestBuildkitConfig(unittest.TestCase):
    def test_cni_pool_size_is_one(self):
        body = read("etc/buildkitd.toml")
        self.assertRegex(body, r"cniPoolSize\s*=\s*1\b")

    def test_wrapper_binary_referenced(self):
        body = read("etc/buildkitd.toml")
        self.assertIn("runsc-buildkit-wrapper.sh", body)

    def test_parallelism_bounded(self):
        body = read("etc/buildkitd.toml")
        m = re.search(r"maxParallelism\s*=\s*(\d+)", body)
        self.assertIsNotNone(m)
        self.assertLessEqual(int(m.group(1)), 4)


class TestSocketGuard(unittest.TestCase):
    def test_guard_removes_only_non_directories(self):
        body = read("bin/cloudpilot-ensure-buildkit-socket.sh")
        self.assertIn("-L", body)          # symlink check
        self.assertIn("! -d", body)        # non-directory check
        self.assertIn("install -d", body)


class TestWatchdogSafety(unittest.TestCase):
    def setUp(self):
        self.body = read("bin/cloudpilot-buildkit-health.sh")

    def test_never_restarts_during_active_build(self):
        self.assertIn("active-build-processes", self.body)
        self.assertIn("recent-state-activity", self.body)

    def test_fail_safe_when_activity_unknown(self):
        self.assertIn("refusing restart", self.body)
        self.assertIn("state-dir-unreadable", self.body)
        self.assertIn("state-dir-missing", self.body)

    def test_cooldown_and_rate_limit(self):
        self.assertIn("WATCHDOG_RESTART_COOLDOWN_SECONDS", self.body)
        self.assertIn("WATCHDOG_MAX_RESTARTS_PER_HOUR", self.body)
        self.assertIn("SKIP cooldown", self.body)
        self.assertIn("SKIP rate-limited", self.body)

    def test_only_restarts_buildkit_unit(self):
        self.assertIn('unit="cloudpilot-buildkit-patched.service"', self.body)
        self.assertNotIn("docker.service", self.body)
        self.assertNotIn("application", self.body.lower().split("restart")[0])

    def test_structured_logging(self):
        self.assertIn("cloudpilot-buildkit-watchdog", self.body)


class TestSystemdUnits(unittest.TestCase):
    def test_daemon_socket_guard_execstartpre(self):
        body = read("systemd/cloudpilot-buildkit-patched.service")
        self.assertIn("cloudpilot-ensure-buildkit-socket.sh", body)
        self.assertIn("Restart=on-failure", body)

    def test_backend_socket_readiness_dropin(self):
        body = read(
            "systemd/cloudpilot-execution-backend-sealed.service.d/"
            "10-socket-readiness.conf"
        )
        self.assertIn("After=cloudpilot-buildkit-patched.service", body)
        self.assertIn("-S /run/cloudpilot-buildkit-patched/buildkitd.sock", body)

    def test_watchdog_timer_periodic(self):
        body = read("systemd/cloudpilot-buildkit-health.timer")
        self.assertIn("OnUnitActiveSec", body)


class TestNoSecrets(unittest.TestCase):
    def test_no_secret_patterns(self):
        for path in HERE.rglob("*"):
            if (path.is_file() and path != Path(__file__)
                    and path.suffix not in {".gz"}):
                text = path.read_text(encoding="utf-8", errors="ignore")
                for pattern in ("BEGIN PRIVATE KEY", "AKIA", "password=",
                                "token=", "secret="):
                    self.assertNotIn(pattern, text, f"{path}: {pattern}")


if __name__ == "__main__":
    unittest.main()
