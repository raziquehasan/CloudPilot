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

    def test_uses_systemd_failure_state_and_never_restarts(self):
        for condition in ("ActiveState=failed", "MainPID=0", "ControlPID=0", "Job="):
            self.assertIn(f"grep -qx '{condition}'", self.body)
        self.assertIn('failed_and_idle || exit 0', self.body)
        self.assertIn('systemctl --job-mode=fail start "$unit"', self.body)
        self.assertNotRegex(self.body, r"systemctl\s+restart")

    def test_structured_logging(self):
        self.assertIn("cloudpilot-buildkit-watchdog", self.body)

    def test_failed_idle_daemon_is_started_once_and_live_builds_are_left_running(self):
        import os
        import shutil
        import subprocess
        import tempfile

        bash = shutil.which("bash")
        if not bash:
            self.skipTest("bash unavailable")
        harness = r'''
set -euo pipefail
script=$1
fixture=$2
mkdir -p "$fixture/state"
cat > "$fixture/settings" <<EOF
BUILDKIT_STATE_DIR="$fixture/state"
BUILDKIT_SOCKET="$fixture/missing-socket"
WATCHDOG_ACTIVITY_WINDOW_SECONDS=120
WATCHDOG_RESTART_COOLDOWN_SECONDS=300
WATCHDOG_MAX_RESTARTS_PER_HOUR=3
EOF
systemctl() {
    if [[ $1 != show ]]; then
        [[ $* == '--job-mode=fail start cloudpilot-buildkit-patched.service' ]]
        printf '%s\n' "$mode" >> "$fixture/actions"
        return
    fi
    case $mode in
        active) printf 'MainPID=47\nControlPID=0\nActiveState=active\nJob=\n' ;;
        transition) printf 'MainPID=0\nControlPID=0\nActiveState=failed\nJob=62\n' ;;
        *) printf 'MainPID=0\nControlPID=0\nActiveState=failed\nJob=\n' ;;
    esac
}
pgrep() { [[ $mode == workers ]]; }
logger() { :; }
for mode in active transition workers failed failed; do
    (source "$script" "$fixture/settings")
done
[[ $(cat "$fixture/actions") == failed ]]
'''
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as fixture:
            script = Path(os.path.relpath(HERE / "bin/cloudpilot-buildkit-health.sh")).as_posix()
            fixture_path = Path(fixture).relative_to(Path.cwd()).as_posix()
            result = subprocess.run([bash, "-c", harness, "watchdog-test", script, fixture_path],
                                    capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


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

    def test_backend_socket_readiness_fails_when_socket_never_appears(self):
        import shlex
        import shutil
        import subprocess
        import tempfile

        shell = shutil.which("sh")
        if not shell:
            self.skipTest("POSIX shell unavailable")
        dropin = read(
            "systemd/cloudpilot-execution-backend-sealed.service.d/"
            "10-socket-readiness.conf"
        )
        command, = (line.removeprefix("ExecStartPre=") for line in dropin.splitlines()
                    if line.startswith("ExecStartPre="))
        executable, option, script = shlex.split(command)
        self.assertEqual((executable, option), ("/bin/sh", "-c"))
        script = script.replace("/run/cloudpilot-buildkit-patched/buildkitd.sock", "missing.sock")
        script = 'sleep() { printf "%s\\n" "$1" >> waits; }\n' + script
        with tempfile.TemporaryDirectory() as temp:
            result = subprocess.run([shell, "-c", script], cwd=temp, capture_output=True,
                                    text=True, timeout=10)
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertIn("buildkit socket not ready", result.stderr)
            self.assertEqual((Path(temp) / "waits").read_text().splitlines(), ["1"] * 90)

    def test_docker_boot_generation_hook_observes_exact_shutdown_cohort(self):
        body = read("systemd/docker.service.d/20-cloudpilot-generation.conf")
        self.assertIn("ExecStartPre=-/usr/local/bin/cloudpilot-docker-generation.py prepare", body)
        self.assertIn("ExecStartPost=-/usr/local/bin/cloudpilot-docker-generation.py start", body)
        self.assertIn("ExecStop=-/usr/local/bin/cloudpilot-docker-generation.py stop", body)
        script = read("bin/cloudpilot-docker-generation.py")
        self.assertIn("/proc/sys/kernel/random/boot_id", script)
        self.assertIn("INVOCATION_ID", script)
        self.assertIn("{{.State.StartedAt}}", script)
        self.assertIn("{{.State.Running}}", script)
        self.assertIn("os.replace(temporary, file)", script)
        self.assertIn("os.fsync", script)
        self.assertNotIn('"restart"', script)

    def test_watchdog_timer_periodic(self):
        body = read("systemd/cloudpilot-buildkit-health.timer")
        self.assertIn("OnUnitActiveSec", body)


class TestBackendHandoffRunbooks(unittest.TestCase):
    def test_backend_handoff_has_no_direct_docker_lifecycle_fallback(self):
        commands = re.compile(
            r"\bdocker(?:\s+--host\s+\S+)?\s+(?:container\s+)?"
            r"(?:create|run|start|restart|stop|kill|rm|rename|update)\b"
        )
        for name in ("phase6-registry-recovery-runbook.md", "production-submission-containment.md"):
            with self.subTest(runbook=name):
                text = (HERE.parents[1] / "docs" / name).read_text(encoding="utf-8")
                shell_blocks = re.findall(r"^```(?:bash|sh|shell)\s*\n(.*?)^```", text, re.M | re.S)
                self.assertTrue(shell_blocks)
                for block in shell_blocks:
                    self.assertNotRegex(block, commands)


class TestDockerGenerationRecorder(unittest.TestCase):
    @unittest.skipUnless(hasattr(__import__("os"), "geteuid") and __import__("os").geteuid() == 0, "Linux root generation recorder")
    def test_systemd_restart_and_host_reboot_preserve_only_exact_shutdown_cohort(self):
        import json
        import runpy
        import tempfile
        record = runpy.run_path(str(HERE / "bin/cloudpilot-docker-generation.py"))["record"]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "infrastructure-generation.json"
            record(root, "host-a:daemon-a", "start", now="2026-12-18T10:00:00Z")
            initial = path.read_bytes()
            record(root, "host-a:daemon-a", "start", now="2026-12-18T10:01:00Z")
            self.assertEqual(path.read_bytes(), initial)
            cohort = {"a" * 64: "2026-12-18T10:02:00Z"}
            record(root, "host-a:daemon-a", "stop", cohort=cohort, now="2026-12-18T11:00:00Z")
            self.assertTrue(json.loads(path.read_text())["stopping"])
            record(root, "host-a:daemon-b", "prepare")
            self.assertTrue(json.loads(path.read_text())["starting"])
            record(root, "host-a:daemon-b", "start", now="2026-12-18T11:01:00Z")
            marker = json.loads(path.read_text())
            self.assertEqual(marker["previousStop"]["containers"], cohort)
            self.assertEqual(marker["previousStop"]["generation"], "host-a:daemon-a")
            record(root, "host-a:daemon-b", "stop", cohort=cohort, now="2026-12-18T12:00:00Z")
            record(root, "host-b:daemon-c", "prepare")
            record(root, "host-b:daemon-c", "start", now="2026-12-19T10:00:00Z")
            self.assertEqual(json.loads(path.read_text())["previousStop"]["generation"], "host-a:daemon-b")
            record(root, "host-b:daemon-d", "start", now="2026-12-19T10:05:00Z")
            self.assertIsNone(json.loads(path.read_text())["previousStop"])


class TestCollectorRedaction(unittest.TestCase):
    def test_collector_applies_redaction_and_notice(self):
        body = read("collect-live-config.sh")
        self.assertIn("redact-stream.sh", body)
        self.assertIn("REDACTION-NOTICE.txt", body)
        self.assertIn("REVIEW REQUIRED BEFORE SHARING", body)

    def test_redaction_filter_masks_secret_shapes(self):
        import shutil
        import subprocess
        bash = shutil.which("bash")
        if not bash:
            self.skipTest("bash unavailable")
        script = HERE / "bin" / "redact-stream.sh"
        sample = "\n".join([
            "DATABASE_URL=postgresql://cloudpilot:hunter2@127.0.0.1:5433/db",
            "API_TOKEN=abc123secret",
            "password: 'sup3r'",
            "key = AKIAIOSFODNN7EXAMPLE",
            "-----BEGIN RSA PRIVATE KEY-----",
            "ordinary log line stays",
        ])
        result = subprocess.run(
            [bash, str(script)], input=sample, text=True,
            capture_output=True, check=True)
        out = result.stdout
        self.assertNotIn("hunter2", out)
        self.assertNotIn("abc123secret", out)
        self.assertNotIn("sup3r", out)
        self.assertNotIn("AKIAIOSFODNN7EXAMPLE", out)
        self.assertNotIn("BEGIN RSA PRIVATE KEY", out)
        self.assertIn("REDACTED PRIVATE KEY BLOCK", out)
        self.assertIn("ordinary log line stays", out)


class TestNoSecrets(unittest.TestCase):
    def test_no_secret_patterns(self):
        for path in HERE.rglob("*"):
            # The redactor and this test legitimately contain
            # the secret-shaped patterns they detect.
            if (path.is_file()
                    and path.name not in {Path(__file__).name,
                                          "redact-stream.sh"}
                    and path.suffix not in {".gz"}):
                text = path.read_text(encoding="utf-8", errors="ignore")
                for pattern in ("BEGIN PRIVATE KEY", "AKIA", "password=",
                                "token=", "secret="):
                    self.assertNotIn(pattern, text, f"{path}: {pattern}")


if __name__ == "__main__":
    unittest.main()
