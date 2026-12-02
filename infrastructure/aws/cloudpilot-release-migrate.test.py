import importlib.util
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location("migrate", Path(__file__).with_name("cloudpilot-release-migrate.py"))
migrate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(migrate)
ROOT = Path(__file__).resolve().parents[2]


class MigrationGateTests(unittest.TestCase):
    def setUp(self):
        self.target = {"database": "fixture", "user": "migrator", "database_oid": 1234,
                       "system_identifier": 5555, "port": 5432, "password": "fixture-only"}
        cfg = patch.object(migrate, "config", return_value=(self.target, object()))
        cfg.start()
        self.addCleanup(cfg.stop)
        self.ledger = migrate.expected_ledger(ROOT)

    def run_phase(self, phase, ledger):
        with patch.object(migrate, "postgres", return_value=ledger), patch.object(migrate, "deploy") as deploy:
            migrate.run(phase, ROOT, Path("fixture.json"))
            return deploy.call_count

    def test_deploy_requires_exact_baseline_with_no_unfinished_rows(self):
        self.assertEqual(self.run_phase("deploy", self.ledger[:19]), 1)
        for rows in (self.ledger, self.ledger[:18], self.ledger[:18] + ["migration|checksum|invalid"]):
            with self.assertRaisesRegex(migrate.Refusal, "baseline-ledger-mismatch"):
                self.run_phase("deploy", rows)

    def test_activation_and_rollback_require_empty_dispatch_and_closed_admission(self):
        self.assertEqual(self.run_phase("closed", self.ledger + ["closed|0", "0", "0", "0"]), 0)
        self.assertEqual(self.run_phase("settled", self.ledger + ["closed|2", "0", "0", "0"]), 0)
        with self.assertRaisesRegex(migrate.Refusal, "admission-not-closed"):
            self.run_phase("closed", self.ledger + ["closed|2", "0", "0", "0"])
        with self.assertRaisesRegex(migrate.Refusal, "unsettled-dispatch"):
            self.run_phase("settled", self.ledger + ["closed|2", "0", "1", "0"])
        with self.assertRaisesRegex(migrate.Refusal, "target-ledger-mismatch"):
            self.run_phase("settled", self.ledger[:-1])

    def test_database_identity_must_match_the_approved_primary(self):
        for identity in ("replica|fixture|migrator|migrator|1234|5555", "primary|fixture|migrator|migrator|1234|6666"):
            result = subprocess.CompletedProcess([], 0, stdout=identity)
            with patch.object(migrate.subprocess, "run", return_value=result):
                with self.assertRaisesRegex(migrate.Refusal, "database-identity-mismatch"):
                    migrate.postgres(self.target, migrate.LEDGER)


if __name__ == "__main__":
    unittest.main()
