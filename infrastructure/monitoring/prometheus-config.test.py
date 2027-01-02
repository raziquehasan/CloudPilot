"""Unit tests for the persistent Prometheus configuration lifecycle."""
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location(
    "prometheus_config", HERE / "prometheus-config.py")
tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tool)

PROM = """global:
  scrape_interval: 15s
scrape_configs:
  - job_name: prometheus
    static_configs:
      - targets: ["127.0.0.1:9090"]
scrape_config_files:
  - /etc/prometheus/optional/application-targets.yml
  - /etc/prometheus/optional/infrastructure-targets.yml
"""

APP = """scrape_configs:
  - job_name: cloudpilot-api
    authorization:
      credentials_file: /run/secrets/cloudpilot_metrics_token
    static_configs:
      - targets: ["host.docker.internal:9464"]
  - job_name: cloudpilot-worker
    authorization:
      credentials_file: /run/secrets/cloudpilot_metrics_token
    static_configs:
      - targets: ["host.docker.internal:9465"]
"""

INFRA = """scrape_configs:
  - job_name: cloudpilot-containers
    authorization:
      credentials_file: /run/secrets/cloudpilot_infra_scrape_token
    static_configs:
      - targets: ["host.docker.internal:9470"]
  - job_name: cloudpilot-postgres
    authorization:
      credentials_file: /run/secrets/cloudpilot_infra_scrape_token
    static_configs:
      - targets: ["host.docker.internal:9471"]
  - job_name: cloudpilot-redis
    authorization:
      credentials_file: /run/secrets/cloudpilot_infra_scrape_token
    static_configs:
      - targets: ["host.docker.internal:9472"]
"""

JOBS = {"prometheus", "cloudpilot-api", "cloudpilot-worker",
        "cloudpilot-containers", "cloudpilot-postgres", "cloudpilot-redis"}


def write_tree(root, prom=PROM, app=APP, infra=INFRA):
    root = Path(root)
    (root / "optional").mkdir(parents=True, exist_ok=True)
    (root / "prometheus.yml").write_text(prom, encoding="utf-8")
    if app is not None:
        (root / "optional" / "application-targets.yml").write_text(app, encoding="utf-8")
    if infra is not None:
        (root / "optional" / "infrastructure-targets.yml").write_text(infra, encoding="utf-8")
    return root


def result(code=0, stdout="", stderr=""):
    return type("Result", (), {"returncode": code, "stdout": stdout, "stderr": stderr})()


def runner_ok(argv, **kwargs):
    if argv[:2] == ["docker", "run"]:
        return result(0, "SUCCESS")
    if argv[:2] == ["docker", "ps"]:
        return result(0, "abc123\n")
    if argv[:3] == ["docker", "kill", "-s"]:
        return result(0, "abc123\n")
    raise AssertionError(f"unexpected argv {argv}")


def fetcher(payload):
    return lambda url: payload


def runtime_yaml(jobs):
    lines = ["global:\n  scrape_interval: 15s\n", "scrape_configs:\n"]
    for job in sorted(jobs):
        lines.append(f"  - job_name: {job}\n")
    return {"status": "success", "data": {"yaml": "".join(lines)}}


class ConfigDirTests(unittest.TestCase):
    def test_expected_jobs_and_credentials(self):
        with tempfile.TemporaryDirectory() as directory:
            root = write_tree(directory)
            self.assertEqual(tool.expected_jobs(root), JOBS)
            self.assertEqual(tool.credential_paths(root),
                             {"cloudpilot_metrics_token", "cloudpilot_infra_scrape_token"})

    def test_missing_main_config_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "optional").mkdir()
            with self.assertRaises(ValueError):
                tool.config_files(root)

    def test_non_run_secrets_credential_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = write_tree(directory, app=APP.replace(
                "/run/secrets/cloudpilot_metrics_token", "/etc/token"))
            with self.assertRaises(ValueError):
                tool.credential_paths(root)


class DeployTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.config_dir = write_tree(base / "live")
        self.candidate = write_tree(base / "candidate")
        self.backup = base / "previous"

    def tearDown(self):
        self.tmp.cleanup()

    def args(self, **overrides):
        values = {"config_dir": self.config_dir, "candidate": self.candidate,
                  "backup_dir": self.backup, "image": "img", "project": "p",
                  "service": "s", "container": "cid", "prometheus_url": "http://x"}
        values.update(overrides)
        return type("Args", (), values)()

    def test_deploy_snapshots_installs_and_verifies(self):
        calls = []
        def runner(argv, **kwargs):
            calls.append(argv)
            return runner_ok(argv)
        fetcher_payload = fetcher(runtime_yaml(JOBS))
        with patch.object(tool, "validate_candidate", lambda *a, **k: None):
            tool.deploy(self.args(), runner=runner, fetcher=fetcher_payload)
        self.assertTrue((self.backup / "prometheus.yml").is_file())
        self.assertEqual(tool.expected_jobs(self.config_dir), JOBS)
        self.assertIn(["docker", "kill", "-s", "HUP", "cid"], calls)

    def test_failed_verify_restores_snapshot(self):
        # Candidate drops the redis job; the running config still has it, so
        # verification must fail and the previous snapshot must be restored.
        candidate = write_tree(Path(self.tmp.name) / "bad-candidate",
                               infra=INFRA.replace(
                                   '  - job_name: cloudpilot-redis\n'
                                   '    authorization:\n'
                                   '      credentials_file: /run/secrets/cloudpilot_infra_scrape_token\n'
                                   '    static_configs:\n'
                                   '      - targets: ["host.docker.internal:9472"]\n', ""))
        def runner(argv, **kwargs):
            return runner_ok(argv)
        before = (self.config_dir / "optional" / "infrastructure-targets.yml").read_text()
        with patch.object(tool, "validate_candidate", lambda *a, **k: None):
            with self.assertRaises(ValueError):
                tool.deploy(self.args(candidate=candidate), runner=runner,
                            fetcher=fetcher(runtime_yaml(JOBS)))
        self.assertEqual((self.config_dir / "optional" / "infrastructure-targets.yml").read_text(), before)
        self.assertEqual(tool.expected_jobs(self.config_dir), JOBS)

    def test_rollback_restores_and_verifies(self):
        tool.snapshot(self.config_dir, self.backup)
        (self.config_dir / "optional" / "infrastructure-targets.yml").unlink()
        def runner(argv, **kwargs):
            return runner_ok(argv)
        tool.rollback(self.args(), runner=runner, fetcher=fetcher(runtime_yaml(JOBS)))
        self.assertTrue((self.config_dir / "optional" / "infrastructure-targets.yml").is_file())

    def test_rollback_without_snapshot_refuses(self):
        with self.assertRaises(ValueError):
            tool.rollback(self.args(), runner=runner_ok, fetcher=fetcher(runtime_yaml(JOBS)))

    def test_replace_contents_preserves_target_directory(self):
        target_inode = (self.config_dir / "prometheus.yml").stat().st_ino
        dir_inode = self.config_dir.stat().st_ino
        tool.replace_contents(self.candidate, self.config_dir)
        self.assertEqual(self.config_dir.stat().st_ino, dir_inode)
        self.assertTrue((self.config_dir / "prometheus.yml").is_file())


class ValidateTests(unittest.TestCase):
    def test_validate_invokes_promtool_with_stub_secrets(self):
        with tempfile.TemporaryDirectory() as directory:
            candidate = write_tree(directory)
            seen = {}
            def runner(argv, **kwargs):
                seen["argv"] = argv
                return result(0, "SUCCESS")
            tool.validate_candidate(candidate, "img", runner)
            argv = seen["argv"]
            self.assertEqual(argv[0:2], ["docker", "run"])
            self.assertIn("promtool", argv)
            secrets_mount = argv[[i for i, x in enumerate(argv) if x == "-v"][-1] + 1]
            self.assertTrue(secrets_mount.endswith(":/run/secrets:ro"))

    def test_validate_failure_surfaces_promtool_error(self):
        with tempfile.TemporaryDirectory() as directory:
            candidate = write_tree(directory)
            def runner(argv, **kwargs):
                return result(1, "", "parse error at line 3")
            with self.assertRaises(ValueError) as caught:
                tool.validate_candidate(candidate, "img", runner)
            self.assertIn("parse error", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
