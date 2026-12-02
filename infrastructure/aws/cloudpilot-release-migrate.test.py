import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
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

    def test_migration_launcher_uses_the_aligned_release_root_and_config(self):
        runner = Path(__file__).with_name("cloudpilot-release.sh").read_text()
        self.assertIn("new=/home/ubuntu/cloudpilot-releases/0a4afa1\n", runner)
        self.assertIn("inputs=/etc/cloudpilot/release-0a4afa1\n", runner)
        self.assertIn('"$1" "$new" "$inputs/migration.json"', runner)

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


@unittest.skipUnless(os.getenv("CLOUDPILOT_DISPOSABLE_FIXTURE") == "yes"
                     and os.getenv("FIXTURE_POSTGRES_PORT"), "requires disposable PostgreSQL")
class LiveProbeTests(unittest.TestCase):
    def test_actual_read_only_probes_refuse_partial_ledger_and_scheduled_dispatch(self):
        port = int(os.environ["FIXTURE_POSTGRES_PORT"])
        env = dict(migrate.ENV, PGHOST="127.0.0.1", PGPORT=str(port), PGUSER="postgres",
                   PGDATABASE="fixture", PGPASSWORD="fixture-admin")
        database = "cloudpilot_release_probe"
        role = "cloudpilot_release_probe_reader"

        def sql(statement, db="fixture"):
            return subprocess.run(["/usr/bin/psql", "-XwqAt", "-F", "|", "-v", "ON_ERROR_STOP=1"],
                                  env=dict(env, PGDATABASE=db), input=statement, text=True,
                                  capture_output=True, timeout=10, check=True).stdout.strip()

        sql(f"CREATE ROLE {role} LOGIN PASSWORD 'fixture-probe-only';")
        self.addCleanup(sql, f"DROP ROLE {role};")
        sql(f"CREATE DATABASE {database};")
        self.addCleanup(sql, f"DROP DATABASE {database};")
        sql(f"""
CREATE TABLE public._prisma_migrations (migration_name text, checksum text, finished_at timestamptz, rolled_back_at timestamptz);
CREATE TABLE public.maintenance_admission (singleton boolean, open boolean, epoch bigint);
CREATE TABLE public.runtime_lifecycle_intents (state text);
CREATE TABLE public.runtime_dispatch_outbox ("nextAttemptAt" timestamptz);
CREATE TABLE public.deployment_recovery_attempts (status text);
INSERT INTO public.maintenance_admission VALUES (true, false, 0);
GRANT SELECT ON ALL TABLES IN SCHEMA public TO {role};
GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO {role};
""", database)
        oid, system_id = sql(
            "SELECT oid, (SELECT system_identifier FROM pg_control_system()) FROM pg_database WHERE datname=current_database();",
            database).split("|")
        expected = migrate.expected_ledger(ROOT)

        def insert(rows):
            for row in rows:
                name, checksum, _ = row.split("|")
                sql(f"INSERT INTO public._prisma_migrations VALUES ('{name}', '{checksum}', now(), NULL);", database)

        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / "migration.json"
            config.write_text(json.dumps(dict(port=port, database=database, user=role, password="fixture-probe-only",
                                              database_oid=int(oid), system_identifier=int(system_id), os_user="nobody")))
            config.chmod(0o600)
            insert(expected[:19])
            migrate.run("baseline", ROOT, config)
            insert(expected[19:21])
            with self.assertRaisesRegex(migrate.Refusal, "target-ledger-mismatch"):
                migrate.run("closed", ROOT, config)
            insert(expected[21:])
            migrate.run("closed", ROOT, config)
            sql('INSERT INTO public.runtime_dispatch_outbox VALUES (now());', database)
            with self.assertRaisesRegex(migrate.Refusal, "unsettled-dispatch"):
                migrate.run("settled", ROOT, config)


if __name__ == "__main__":
    unittest.main()
