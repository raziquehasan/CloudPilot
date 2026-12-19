#!/usr/bin/env python3
"""Feature activation policy regressions. File cases require a disposable Linux root."""
import json
import os
from pathlib import Path
import runpy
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
