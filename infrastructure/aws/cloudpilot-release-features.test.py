#!/usr/bin/env python3
"""Feature activation policy regressions. File cases require a disposable Linux root."""
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest

POLICY = runpy.run_path(str(Path(__file__).with_name("cloudpilot-release-features.py")))
COMMIT = "a" * 40


def document(**overrides):
    value = {
        "schema": 1,
        "release": COMMIT,
        "authorization": {
            "id": "0685d2cf-b76d-4e1c-bffa-10bc77297078",
            "reference": "operator-approved-monitoring-activation",
            "recorded_at": "2026-12-14T14:03:35.962140+00:00",
        },
        "activations": [
            {"role": "api", "flag": "MANUAL_RECOVERY_ENABLED", "value": "true"},
            {"role": "worker", "flag": "MANUAL_RECOVERY_ENABLED", "value": "true"},
            {"role": "worker", "flag": "HEALTH_MONITORING_ENABLED", "value": "true"},
        ],
    }
    value.update(overrides)
    return value


class AssignmentTests(unittest.TestCase):
    def test_approved_operational_features_validate(self):
        approved = POLICY["validate_assignments"]({
            "api": {"MANUAL_RECOVERY_ENABLED": "true", "AWS_INVENTORY_ENABLED": "true"},
            "worker": {"MANUAL_RECOVERY_ENABLED": "true", "HEALTH_MONITORING_ENABLED": "true"},
        })
        self.assertEqual(approved["api"]["MANUAL_RECOVERY_ENABLED"], "true")
        self.assertEqual(approved["worker"]["HEALTH_MONITORING_ENABLED"], "true")

    def test_boot_recovery_requires_worker_specific_release_approval(self):
        flag = "INFRASTRUCTURE_BOOT_RECOVERY_ENABLED"
        self.assertEqual(POLICY["validate_assignments"]({"worker": {flag: "true"}}), {"worker": {flag: "true"}})
        with self.assertRaises(ValueError):
            POLICY["validate_assignments"]({"api": {flag: "true"}})
        with self.assertRaises(ValueError):
            POLICY["validate_assignments"]({"worker": {flag: "true", "AUTO_RECOVERY_ENABLED": "true"}})

    def test_baseline_only_validates_to_empty(self):
        self.assertEqual(POLICY["validate_assignments"]({}), {})

    def test_rejects_never_approvable_and_unknown_flags(self):
        for flags in (
            {"api": {"AUTO_RECOVERY_ENABLED": "true"}},
            {"worker": {"AUTO_RECOVERY_ENABLED": "true"}},
            {"web": {"PERSONA_ASSISTANT_READ_ONLY": "true"}},
            {"api": {"DEPLOYMENT_LOGS_ENABLED": "true"}},
            {"worker": {"AWS_INVENTORY_ENABLED": "true"}},
            {"admin": {"MANUAL_RECOVERY_ENABLED": "true"}},
            {"api": {"MANUAL_RECOVERY_ENABLED": "false"}},
            {"api": {"MANUAL_RECOVERY_ENABLED": "yes"}},
            {"api": {"MANUAL_RECOVERY_ENABLED": True}},
            {"api": "MANUAL_RECOVERY_ENABLED"},
            ["api"],
            "api",
        ):
            with self.subTest(flags=flags), self.assertRaises(ValueError):
                POLICY["validate_assignments"](flags)

    def test_document_binding_and_authorization(self):
        self.assertEqual(POLICY["validate"](document(), COMMIT)["api"],
                         {"MANUAL_RECOVERY_ENABLED": "true"})
        for mutate in (
            lambda d: d.update(release="b" * 40),
            lambda d: d.update(release=COMMIT.upper()),
            lambda d: d.update(schema=2),
            lambda d: d.update(schema="1"),
            lambda d: d.update(extra=True),
            lambda d: d["authorization"].update(id="not-a-uuid"),
            lambda d: d["authorization"].update(reference=""),
            lambda d: d["authorization"].update(recorded_at="yesterday"),
            lambda d: d.update(activations={"api": {"MANUAL_RECOVERY_ENABLED": "true"}}),
            lambda d: d["activations"].append({"role": "api", "flag": "MANUAL_RECOVERY_ENABLED", "value": "true"}),
            lambda d: d["activations"].append({"role": "api", "flag": "AUTO_RECOVERY_ENABLED", "value": "true"}),
            lambda d: d["activations"].append({"role": "api", "flag": "X", "value": "true", "extra": 1}),
        ):
            candidate = document()
            mutate(candidate)
            with self.subTest(candidate=candidate), self.assertRaises(ValueError):
                POLICY["validate"](candidate, COMMIT)


class EffectiveFlagTests(unittest.TestCase):
    """Pre-interruption feature policy coverage. No root or systemd required."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.inputs = self.root / "inputs"
        self.inputs.mkdir()
        self.dump = self.root / "dump"
        self.dump.mkdir()
        self.old_env = self.root / "old.env"
        self.old_env.write_text("NODE_ENV=production\n")
        self.release_env = self.root / "release.env"
        self.release_env.write_text("NODE_ENV=production\n")
        self.web_env = self.write_env("web.env", "PERSONA_ASSISTANT_READ_ONLY=false\n")

    def write_env(self, name, text):
        path = self.root / name
        path.write_text(text)
        return str(path)

    def write_unit(self, role, environment_files, environment=None, unset=None):
        properties = {
            "Environment": {"type": "as", "data": environment or []},
            "EnvironmentFiles": {
                "type": "a(sb)",
                "data": [[path, False] for path in environment_files],
            },
            "UnsetEnvironment": {"type": "as", "data": unset or []},
        }
        line = json.dumps({"type": "a{sv}", "data": [properties]})
        (self.dump / f"{role}.dump").write_text(line + "\n")
        (self.dump / f"{role}.overlays").write_text(
            f"{self.old_env}\n{self.release_env}\n")

    def write_all_units(self, api_files, worker_files, api_env=None, worker_env=None):
        self.write_unit("api", api_files, api_env)
        self.write_unit("web", [self.web_env])
        self.write_unit("worker", worker_files, worker_env)

    def production_like_units(self):
        monitoring = self.write_env("monitoring.env",
                                    "MANUAL_RECOVERY_ENABLED=true\nAUTO_RECOVERY_ENABLED=false\n")
        worker_monitoring = self.write_env("worker-monitoring.env",
                                           "MANUAL_RECOVERY_ENABLED=true\n"
                                           "HEALTH_MONITORING_ENABLED=true\n"
                                           "AUTO_RECOVERY_ENABLED=false\n")
        api_base = self.write_env("api-base.env", "AUTO_RECOVERY_ENABLED=false\n")
        worker_base = self.write_env("worker-base.env", "AUTO_RECOVERY_ENABLED=false\n")
        self.write_all_units(
            [api_base, monitoring], [worker_base, worker_monitoring],
            api_env=["AWS_INVENTORY_ENABLED=false"])

    def approved(self, **roles):
        return {role: flags for role, flags in roles.items()}

    def test_missing_policy_rejects_enabled_operational_flags(self):
        self.production_like_units()
        with self.assertRaises(ValueError):
            POLICY["check_effective"](
                self.inputs, COMMIT, self.dump, self.approved())

    def test_matching_policy_passes(self):
        self.production_like_units()
        approved = self.approved(
            api={"MANUAL_RECOVERY_ENABLED": "true"},
            worker={"MANUAL_RECOVERY_ENABLED": "true",
                    "HEALTH_MONITORING_ENABLED": "true"})
        self.assertEqual(
            POLICY["check_effective"](self.inputs, COMMIT, self.dump, approved), approved)

    def test_unapproved_enabled_flag_fails(self):
        monitoring = self.write_env("monitoring.env", "MANUAL_RECOVERY_ENABLED=true\n")
        api_base = self.write_env("api-base.env",
                                  "AUTO_RECOVERY_ENABLED=false\nAWS_INVENTORY_ENABLED=false\n")
        self.write_all_units([api_base, monitoring], [self.web_env],
                             api_env=["AWS_INVENTORY_ENABLED=false"])
        with self.assertRaises(ValueError):
            POLICY["check_effective"](
                self.inputs, COMMIT, self.dump, self.approved())

    def test_candidate_overlay_flags_are_checked(self):
        self.release_env.write_text("MANUAL_RECOVERY_ENABLED=true\n")
        clean_release = self.write_env("clean-release.env", "NODE_ENV=production\n")
        api_base = self.write_env("api-base.env",
                                  "AUTO_RECOVERY_ENABLED=false\nAWS_INVENTORY_ENABLED=false\n")
        worker_base = self.write_env("worker-base.env",
                                     "AUTO_RECOVERY_ENABLED=false\nMANUAL_RECOVERY_ENABLED=false\n"
                                     "HEALTH_MONITORING_ENABLED=false\n")
        self.write_unit("api", [api_base], environment=["AWS_INVENTORY_ENABLED=false"])
        (self.dump / "api.overlays").write_text(f"{self.old_env}\n{self.release_env}\n")
        self.write_unit("web", [self.web_env])
        (self.dump / "web.overlays").write_text(f"{self.old_env}\n{clean_release}\n")
        self.write_unit("worker", [worker_base])
        (self.dump / "worker.overlays").write_text(f"{self.old_env}\n{clean_release}\n")
        approved = self.approved(api={"MANUAL_RECOVERY_ENABLED": "true"})
        self.assertEqual(
            POLICY["check_effective"](self.inputs, COMMIT, self.dump, approved), approved)
        with self.assertRaises(ValueError):
            POLICY["check_effective"](self.inputs, COMMIT, self.dump, self.approved())

    def test_unset_environment_fails_closed(self):
        base = self.write_env("api-base.env",
                              "MANUAL_RECOVERY_ENABLED=false\nAUTO_RECOVERY_ENABLED=false\n")
        self.write_unit("api", [base],
                        environment=["AWS_INVENTORY_ENABLED=false"],
                        unset=["MANUAL_RECOVERY_ENABLED"])
        self.write_unit("web", [self.web_env])
        worker_base = self.write_env("worker-base.env",
                                     "AUTO_RECOVERY_ENABLED=false\nMANUAL_RECOVERY_ENABLED=false\n"
                                     "HEALTH_MONITORING_ENABLED=false\n")
        self.write_unit("worker", [worker_base])
        with self.assertRaises(ValueError):
            POLICY["check_effective"](
                self.inputs, COMMIT, self.dump, self.approved())

    def test_auto_recovery_enabled_flag_fails_without_approval(self):
        base = self.write_env("api-base.env", "AUTO_RECOVERY_ENABLED=true\n")
        self.write_unit("api", [base], environment=["AWS_INVENTORY_ENABLED=false"])
        self.write_unit("web", [self.web_env])
        worker_base = self.write_env("worker-base.env",
                                     "AUTO_RECOVERY_ENABLED=false\nMANUAL_RECOVERY_ENABLED=false\n"
                                     "HEALTH_MONITORING_ENABLED=false\n")
        self.write_unit("worker", [worker_base])
        with self.assertRaises(ValueError):
            POLICY["check_effective"](self.inputs, COMMIT, self.dump, self.approved())


SCRIPT = Path(__file__).with_name("cloudpilot-release-features.py")
BASELINE = {
    "api": ("AWS_INVENTORY_ENABLED", "AUTO_RECOVERY_ENABLED", "MANUAL_RECOVERY_ENABLED"),
    "web": ("PERSONA_ASSISTANT_READ_ONLY",),
    "worker": ("AUTO_RECOVERY_ENABLED", "MANUAL_RECOVERY_ENABLED", "HEALTH_MONITORING_ENABLED",
               "INFRASTRUCTURE_BOOT_RECOVERY_ENABLED"),
}


@unittest.skipUnless(hasattr(os, "geteuid") and os.geteuid() == 0, "Linux root required")
class CommandLineTests(unittest.TestCase):
    """Run the real entry point exactly as cloudpilot-release.sh does."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.root.chmod(0o755)
        self.inputs = self.root / "inputs"
        self.inputs.mkdir(mode=0o700)
        self.dump = self.root / "dump"
        self.dump.mkdir(mode=0o700)
        self.build()

    def build(self, overrides=None, candidate=None):
        """Write per-role dumps. ``overrides`` replaces baseline values in the
        previous environment file; ``candidate`` is the candidate overlay text."""
        overrides = overrides or {}
        candidate = candidate or {}
        for role, flags in BASELINE.items():
            base = self.root / f"{role}-base.env"
            base.write_text("".join(
                f"{flag}={overrides.get(role, {}).get(flag, 'false')}\n" for flag in flags))
            overlay = self.inputs / f"{role}.env"
            overlay.write_text("".join(
                f"{flag}={value}\n" for flag, value in candidate.get(role, {}).items())
                or "NODE_ENV=production\n")
            properties = {
                "Environment": {"type": "as", "data": []},
                "EnvironmentFiles": {"type": "a(sb)", "data": [[str(base), False]]},
                "UnsetEnvironment": {"type": "as", "data": []},
            }
            (self.dump / f"{role}.dump").write_text(
                json.dumps({"type": "a{sv}", "data": [properties]}) + "\n")
            (self.dump / f"{role}.overlays").write_text(f"\n{overlay}\n")

    def policy(self, text=None, mode=0o600, **overrides):
        path = self.inputs / "feature-activations.json"
        path.write_text(text if text is not None else json.dumps(document(**overrides)))
        path.chmod(mode)

    def arguments(self):
        return ("check-effective", str(self.inputs), COMMIT, str(self.dump))

    def run_cli(self, *arguments):
        return subprocess.run(
            [sys.executable, "-I", str(SCRIPT), *arguments],
            capture_output=True, text=True, timeout=30)

    def assertAccepted(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def assertRefused(self, result):
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("NO-GO [feature-policy]", result.stderr)

    def test_release_runner_argument_count_is_accepted(self):
        self.assertAccepted(self.run_cli(*self.arguments()))

    def test_incorrect_argument_counts_are_refused(self):
        arguments = self.arguments()
        for supplied in ((), arguments[:1], arguments[:2], arguments[:3],
                         arguments + ("extra",)):
            with self.subTest(count=len(supplied)):
                self.assertRefused(self.run_cli(*supplied))
        self.assertRefused(self.run_cli("verify", *arguments[1:]))

    def test_matching_policy_is_accepted(self):
        self.build({"api": {"MANUAL_RECOVERY_ENABLED": "true"},
                    "worker": {"MANUAL_RECOVERY_ENABLED": "true",
                               "HEALTH_MONITORING_ENABLED": "true"}})
        self.policy()
        self.assertAccepted(self.run_cli(*self.arguments()))

    def test_missing_policy_refuses_enabled_operational_flags(self):
        self.build({"api": {"MANUAL_RECOVERY_ENABLED": "true"},
                    "worker": {"MANUAL_RECOVERY_ENABLED": "true",
                               "HEALTH_MONITORING_ENABLED": "true"}})
        self.assertRefused(self.run_cli(*self.arguments()))

    def test_unapproved_enabled_flag_is_refused(self):
        self.build({"api": {"AWS_INVENTORY_ENABLED": "true"}})
        self.policy()
        self.assertRefused(self.run_cli(*self.arguments()))

    def test_candidate_overlay_flags_need_approval(self):
        self.build(candidate={"worker": {"HEALTH_MONITORING_ENABLED": "true"}})
        self.assertRefused(self.run_cli(*self.arguments()))
        self.policy(activations=[
            {"role": "worker", "flag": "HEALTH_MONITORING_ENABLED", "value": "true"}])
        self.assertAccepted(self.run_cli(*self.arguments()))

    def test_approved_flag_missing_from_effective_configuration_is_refused(self):
        self.policy()
        self.assertRefused(self.run_cli(*self.arguments()))

    def test_malformed_or_mismatched_policy_is_refused(self):
        for label, kwargs in {
            "json": {"text": "{not json"},
            "release": {"release": "b" * 40},
            "schema": {"schema": 2},
            "duplicate": {"text": json.dumps(document()).replace(
                '"schema": 1', '"schema": 1, "schema": 1')},
            "mode": {"mode": 0o644},
        }.items():
            with self.subTest(label=label):
                self.policy(**kwargs)
                self.assertRefused(self.run_cli(*self.arguments()))

    def test_automatic_recovery_activation_is_prohibited(self):
        self.build({"api": {"AUTO_RECOVERY_ENABLED": "true"}})
        self.assertRefused(self.run_cli(*self.arguments()))
        self.policy(activations=[
            {"role": "api", "flag": "AUTO_RECOVERY_ENABLED", "value": "true"}])
        self.assertRefused(self.run_cli(*self.arguments()))
        self.build()
        self.assertRefused(self.run_cli(*self.arguments()))

    def test_boot_recovery_stays_disabled_without_explicit_approval(self):
        flag = "INFRASTRUCTURE_BOOT_RECOVERY_ENABLED"
        self.build({"worker": {flag: "true"}})
        self.assertRefused(self.run_cli(*self.arguments()))

    def test_requires_root(self):
        for path in (self.root, self.inputs, self.dump, *self.dump.iterdir(),
                     *self.inputs.iterdir(), *self.root.glob("*.env")):
            path.chmod(0o755 if path.is_dir() else 0o644)
        # Drop privileges inside the interpreter, then run the unmodified
        # script source as ``__main__`` so the root check is exercised.
        launcher = (
            "import hashlib, json, os, pathlib, re, stat, sys\n"
            "source = open(sys.argv[1]).read()\n"
            "os.setuid(65534)\n"
            "sys.argv = sys.argv[1:]\n"
            "exec(compile(source, sys.argv[0], 'exec'), {'__name__': '__main__'})\n")
        result = subprocess.run(
            [sys.executable, "-I", "-c", launcher, str(SCRIPT), *self.arguments()],
            capture_output=True, text=True, timeout=30)
        self.assertRefused(result)


@unittest.skipUnless(hasattr(os, "geteuid") and os.geteuid() == 0, "Linux root required")
class PolicyFileTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.path = self.directory / POLICY["POLICY_NAME"]

    def write(self, value):
        self.path.write_text(json.dumps(value))
        self.path.chmod(0o600)

    def test_missing_policy_approves_nothing(self):
        self.assertEqual(POLICY["activations"](self.directory, COMMIT), {})

    def test_valid_policy_file(self):
        self.write(document())
        approved = POLICY["activations"](self.directory, COMMIT)
        self.assertEqual(approved["worker"]["HEALTH_MONITORING_ENABLED"], "true")
        with self.assertRaises(ValueError):
            POLICY["activations"](self.directory, "b" * 40)

    def test_missing_policy_file_still_rejects_enabled_flags(self):
        env = self.directory / "monitoring.env"
        env.write_text("MANUAL_RECOVERY_ENABLED=true\n")
        dump = self.directory / "dump"
        dump.mkdir()
        properties = {
            "Environment": {"type": "as", "data": ["AWS_INVENTORY_ENABLED=false"]},
            "EnvironmentFiles": {"type": "a(sb)", "data": [[str(env), False]]},
            "UnsetEnvironment": {"type": "as", "data": []},
        }
        clean = self.directory / "clean.env"
        clean.write_text("NODE_ENV=production\n")
        for role in ("api", "web", "worker"):
            (dump / f"{role}.dump").write_text(
                json.dumps({"type": "a{sv}", "data": [properties]}) + "\n")
            (dump / f"{role}.overlays").write_text(f"\n{clean}\n")
        with self.assertRaises(ValueError):
            POLICY["check_effective"](self.directory, COMMIT, dump)

    def test_rejects_unsafe_and_malformed_files(self):
        self.write(document())
        self.path.chmod(0o644)
        with self.assertRaises(ValueError):
            POLICY["activations"](self.directory, COMMIT)
        self.path.chmod(0o600)
        self.path.unlink()
        self.path.symlink_to(self.directory / "missing")
        with self.assertRaises((OSError, ValueError)):
            POLICY["activations"](self.directory, COMMIT)
        self.path.unlink()
        self.path.write_text("{not json")
        self.path.chmod(0o600)
        with self.assertRaises(ValueError):
            POLICY["activations"](self.directory, COMMIT)
        duplicate = json.dumps(document()).replace('"schema": 1', '"schema": 1, "schema": 1')
        self.path.write_text(duplicate)
        self.path.chmod(0o600)
        with self.assertRaises(ValueError):
            POLICY["activations"](self.directory, COMMIT)


if __name__ == "__main__":
    unittest.main()
