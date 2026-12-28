import unittest
import runpy
import tempfile
import hashlib
import json
import os
from pathlib import Path

POLICY = runpy.run_path(str(
    Path(__file__).with_name("cloudpilot-release-features.py")
))

@unittest.skipUnless(
    hasattr(os, "geteuid") and os.geteuid() == 0,
    "Linux root required"
)
class PreviousPolicyTests(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.commit = "a" * 40

        self.inputs = self.root / (
            "release-phase6-" + self.commit
        )
        self.state = self.root / (
            "cloudpilot-release-phase6-" + self.commit
        )

        self.inputs.mkdir(mode=0o700)
        self.state.mkdir(mode=0o700)

        self.policy = self.inputs / "feature-activations.json"
        self.ledger = self.state / "inputs.sha256"

        self.write(self.state / "migration-verified", b"")
        self.write(self.ledger, b"")

    def write(self, path, raw):
        path.write_bytes(raw)
        path.chmod(0o600)

    def document(self):
        return {
            "schema": 1,
            "release": self.commit,
            "authorization": {
                "id": "12345678-1234-1234-1234-123456789abc",
                "reference": "regression-test",
                "recorded_at": "2026-12-27T12:00:00Z"
            },
            "activations": [{
                "role": "worker",
                "flag": "INFRASTRUCTURE_BOOT_RECOVERY_ENABLED",
                "value": "true"
            }]
        }

    def approve(self):
        raw = json.dumps(self.document()).encode()
        self.write(self.policy, raw)
        digest = hashlib.sha256(raw).hexdigest()
        self.write(
            self.ledger,
            f"{digest}  {self.policy}\n".encode()
        )

    def read(self):
        return POLICY["previous_activations"](
            self.inputs, self.commit, self.root
        )

    def test_legacy_without_phase6_transaction(self):
        self.ledger.unlink()
        (self.state / "migration-verified").unlink()
        self.state.rmdir()
        self.inputs.rmdir()
        self.assertEqual(self.read(), {})

    def test_partial_transaction_rejected(self):
        self.inputs.rmdir()
        with self.assertRaises(OSError):
            self.read()

    def test_approved_previous_policy(self):
        self.approve()
        self.assertEqual(self.read(), {
            "worker": {
                "INFRASTRUCTURE_BOOT_RECOVERY_ENABLED": "true"
            }
        })

    def test_missing_unrecorded_policy(self):
        self.assertEqual(self.read(), {})

    def test_tampered_policy_rejected(self):
        self.approve()
        self.write(self.policy, self.policy.read_bytes() + b"\n")
        with self.assertRaises(ValueError):
            self.read()

    def test_deleted_policy_rejected(self):
        self.approve()
        self.policy.unlink()
        with self.assertRaises(ValueError):
            self.read()

    def test_unrecorded_policy_rejected(self):
        self.write(
            self.policy,
            json.dumps(self.document()).encode()
        )
        with self.assertRaises(ValueError):
            self.read()

    def test_unsafe_permissions_rejected(self):
        self.approve()
        self.policy.chmod(0o644)
        with self.assertRaises(ValueError):
            self.read()

    def test_missing_transaction_marker_rejected(self):
        self.approve()
        (self.state / "migration-verified").unlink()
        with self.assertRaises(OSError):
            self.read()

if __name__ == "__main__":
    unittest.main()
