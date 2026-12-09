import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

SPEC = importlib.util.spec_from_file_location("migrate", Path(__file__).with_name("cloudpilot-release-migrate.py"))
migrate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(migrate)
ROOT = Path(__file__).resolve().parents[2]
CATALOG = Path(__file__).with_name("cloudpilot-release-hosting-schema.json").read_text()


class MigrationGateTests(unittest.TestCase):
    def setUp(self):
        self.target = {"database": "fixture", "user": "migrator", "database_oid": 1234,
                       "system_identifier": 5555, "port": 5432, "password": "fixture-only"}
        cfg = patch.object(migrate, "config", return_value=(self.target, object()))
        cfg.start()
        self.addCleanup(cfg.stop)
        self.addCleanup((temporary := tempfile.TemporaryDirectory()).cleanup)
        self.legacy = Path(temporary.name)
        relative = Path("packages/database/prisma/migrations")
        for source in (ROOT / relative).iterdir():
            if source.is_dir() and source.name != migrate.HOSTING_MIGRATION:
                shutil.copytree(source, self.legacy / relative / source.name)
        self.ledger = migrate.expected_ledger(self.legacy)

    def run_phase(self, phase, ledger, phase6=False):
        with (patch.object(migrate, "postgres", return_value=ledger), patch.object(migrate, "deploy") as deploy,
              patch.object(migrate, "grant_hosting_access") as grant):
            migrate.run(phase, ROOT if phase6 else self.legacy, Path("fixture.json"), phase6)
            self.assertEqual(grant.call_count, int(phase6 and phase == "deploy"))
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

    def test_phase6_checks_exact_history_schema_and_closed_epoch(self):
        expected = migrate.expected_ledger(ROOT, phase6=True)
        self.assertEqual(expected[:-1], self.ledger)
        self.target.update(admission_epoch=2, api_db_role="api", worker_db_role="worker")
        baseline = self.ledger + ["closed|2", "0", "0", "0", "t", "t", "t"]
        after = expected + ["closed|2", "0", "0", "0", CATALOG, "2"]
        self.assertEqual(self.run_phase("deploy", baseline, True), 1)
        self.assertEqual(self.run_phase("closed", after, True), 0)
        for action, rows, reason in (
            ("deploy", ["wrong-checksum", *baseline[1:]], "baseline-ledger-mismatch"),
            ("deploy", self.ledger + ["closed|1", *baseline[23:]], "baseline-state-mismatch"),
            ("deploy", baseline[:-3] + ["f", "t", "t"], "baseline-state-mismatch"),
            ("deploy", baseline[:-2] + ["f", "t"], "does-not-own-github-installations"),
            ("deploy", baseline[:-1] + ["f"], "missing-ddl-privileges"),
            ("closed", after[:-2] + ["{}", "2"], "hosting-schema-mismatch"),
            ("closed", after[:-1] + ["1"], "hosting-grants-mismatch"),
            ("closed", expected + ["closed|3", *after[24:]], "admission-not-closed"),
            ("settled", expected + ["closed|1", *after[24:]], "admission-not-closed"),
        ):
            with self.subTest(reason=reason), self.assertRaisesRegex(migrate.Refusal, reason):
                self.run_phase(action, rows, True)
        self.assertEqual(self.run_phase("settled", expected + ["closed|3", *after[24:]], True), 0)

    def test_phase6_upgrade_baseline_allows_post_hosting_migrations(self):
        self.target.update(admission_epoch=2, api_db_role="api", worker_db_role="worker")
        with tempfile.TemporaryDirectory() as tmp:
            candidate = Path(tmp) / "release"
            shutil.copytree(ROOT / "packages/database/prisma/migrations",
                            candidate / "packages/database/prisma/migrations")
            post = candidate / "packages/database/prisma/migrations" / "20261210000000_post_hosting_review"
            post.mkdir()
            (post / "migration.sql").write_text("SELECT 1;\n")
            expected = migrate.expected_ledger(candidate, phase6=True)
            self.assertEqual(len(expected), len(migrate.expected_ledger(ROOT, phase6=True)) + 1)
            ledger = expected[:-1]
            baseline = ledger + ["closed|2", "0", "0", "0", "t", "t", "t"]
            with (patch.object(migrate, "postgres", return_value=baseline),
                  patch.object(migrate, "deploy") as deploy,
                  patch.object(migrate, "grant_hosting_access") as grant):
                migrate.run("baseline", candidate, Path("fixture.json"), True)
                deploy.assert_not_called()
                grant.assert_not_called()
            with (patch.object(migrate, "postgres", return_value=baseline),
                  patch.object(migrate, "deploy") as deploy,
                  patch.object(migrate, "grant_hosting_access") as grant):
                migrate.run("deploy", candidate, Path("fixture.json"), True)
                deploy.assert_called_once()
                grant.assert_called_once()
            broken = ledger[:5] + ledger[6:]
            with (patch.object(migrate, "postgres", return_value=broken + baseline[len(ledger):]),
                  patch.object(migrate, "deploy") as deploy,
                  self.assertRaisesRegex(migrate.Refusal, "baseline-ledger-mismatch")):
                migrate.run("deploy", candidate, Path("fixture.json"), True)
            deploy.assert_not_called()

    def test_phase6_upgrade_without_migration_replay(self):
        self.target.update(
            admission_epoch=2,
            api_db_role="api",
            worker_db_role="worker"
        )

        expected = migrate.expected_ledger(ROOT, phase6=True)
        reconciled = expected[-1].replace("|finished", "|rolled-back")

        for ledger in (
            expected,
            expected[:-1] + [reconciled, expected[-1]],
        ):
            baseline = ledger + ["closed|2", "0", "0", "0", "f", "t", "t"]
            closed = ledger + ["closed|2", "0", "0", "0", CATALOG, "2"]

            for action in ("baseline", "deploy"):
                with self.subTest(action=action):
                    with (
                        patch.object(migrate, "postgres", side_effect=[baseline, closed]),
                        patch.object(migrate, "deploy") as deploy,
                        patch.object(migrate, "grant_hosting_access") as grant
                    ):
                        migrate.run(action, ROOT, Path("fixture.json"), True)
                        deploy.assert_not_called()
                        grant.assert_not_called()

            for invalid in (
                closed[:-2] + ["{}", "2"],
                closed[:-1] + ["1"],
                ledger + ["closed|3", "0", "0", "0", CATALOG, "2"],
                ledger + ["unsafe|2", "0", "0", "0", CATALOG, "2"],
                ledger + ["closed|2", "1", "0", "0", CATALOG, "2"],
                ledger[:-1] + ["closed|2", "0", "0", "0", CATALOG, "2"],
            ):
                with (
                    patch.object(migrate, "postgres", side_effect=[baseline, invalid]),
                    patch.object(migrate, "deploy") as deploy,
                    patch.object(migrate, "grant_hosting_access") as grant
                ):
                    with self.assertRaises(migrate.Refusal):
                        migrate.run("deploy", ROOT, Path("fixture.json"), True)
                    deploy.assert_not_called()
                    grant.assert_not_called()

        for invalid_ledger in (
            expected + [expected[-1]],
            expected[:-1] + [reconciled],
            expected[:-1] + [
                expected[-1].split("|")[0] + "|" + "0" * 64 + "|finished"
            ],
        ):
            with (
                patch.object(migrate, "postgres", return_value=(
                    invalid_ledger + ["closed|2", "0", "0", "0", "f", "t", "t"]
                )),
                patch.object(migrate, "deploy") as deploy,
                patch.object(migrate, "grant_hosting_access") as grant
            ):
                with self.assertRaises(migrate.Refusal):
                    migrate.run("deploy", ROOT, Path("fixture.json"), True)
                deploy.assert_not_called()
                grant.assert_not_called()

    def test_accepts_only_complete_matching_prisma_reconciliation(self):
        self.target.update(admission_epoch=2, api_db_role="api", worker_db_role="worker")
        expected = migrate.expected_ledger(ROOT, phase6=True)
        reconciled = expected[-1].replace("|finished", "|rolled-back")
        status = ["closed|2", "0", "0", "0", CATALOG, "2"]
        self.assertEqual(self.run_phase("closed", expected[:-1] + [reconciled, expected[-1]] + status, True), 0)
        for bad in (
            expected + [expected[-1]],
            expected + [reconciled.replace("|rolled-back", "|invalid")],
            expected + [reconciled.replace(migrate.HOSTING_MIGRATION, "unexpected_migration")],
            expected + [reconciled.split("|")[0] + "|" + "0" * 64 + "|rolled-back"],
            expected[:-1] + [reconciled],
        ):
            with self.subTest(ledger=bad[-2:]), self.assertRaisesRegex(migrate.Refusal, "target-ledger-mismatch"):
                self.run_phase("closed", bad + status, True)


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
CREATE TABLE public._prisma_migrations (
 migration_name text, checksum text, started_at timestamptz NOT NULL DEFAULT now(),
 finished_at timestamptz, rolled_back_at timestamptz);
CREATE TABLE public.maintenance_admission (singleton boolean, open boolean, epoch bigint);
CREATE TABLE public.runtime_lifecycle_intents (state text);
CREATE TABLE public.runtime_dispatch_outbox ("nextAttemptAt" timestamptz);
CREATE TABLE public.deployment_recovery_attempts (status text);
CREATE TABLE public.deployment_runtime_instances (
 "workspaceId" uuid, "projectId" uuid, "deploymentId" uuid, id uuid,
 PRIMARY KEY ("workspaceId", "projectId", "deploymentId", id));
CREATE TABLE public.github_installations (id uuid);
INSERT INTO public.maintenance_admission VALUES (true, false, 7);
GRANT SELECT ON ALL TABLES IN SCHEMA public TO {role};
GRANT USAGE, CREATE ON SCHEMA public TO {role};
GRANT INSERT, UPDATE ON public._prisma_migrations TO {role};
GRANT REFERENCES ON public.deployment_runtime_instances TO {role};
GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO {role};
""", database)
        oid, system_id = sql(
            "SELECT oid, (SELECT system_identifier FROM pg_control_system()) FROM pg_database WHERE datname=current_database();",
            database).split("|")
        expected = migrate.expected_ledger(ROOT, phase6=True)

        def insert(rows):
            for row in rows:
                name, checksum, _ = row.split("|")
                sql(f"INSERT INTO public._prisma_migrations (migration_name, checksum, finished_at) VALUES ('{name}', '{checksum}', now());",
                    database)

        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / "migration.json"
            config.write_text(json.dumps(dict(port=port, database=database, user=role, password="fixture-probe-only",
                                              database_oid=int(oid), system_identifier=int(system_id), os_user="nobody",
                                              admission_epoch=7, api_db_role=role, worker_db_role=role)))
            config.chmod(0o600)
            insert(expected[:-1])
            with self.assertRaisesRegex(migrate.Refusal, "does-not-own-github-installations"):
                migrate.run("baseline", ROOT, config, True)
            sql(f"ALTER TABLE public.github_installations OWNER TO {role};", database)
            migrate.run("baseline", ROOT, config, True)
            with self.assertRaisesRegex(migrate.Refusal, "target-ledger-mismatch"):
                migrate.run("closed", ROOT, config, True)
            migration = ROOT / "packages/database/prisma/migrations" / migrate.HOSTING_MIGRATION / "migration.sql"
            sql(migration.read_text(), database)
            sql(f"GRANT SELECT ON public.application_routes TO {role};", database)
            insert(expected[-1:])
            with self.assertRaisesRegex(migrate.Refusal, "hosting-grants-mismatch"):
                migrate.run("closed", ROOT, config, True)
            grant_target = dict(json.loads(config.read_text()), user="postgres", password="fixture-admin")
            migrate.grant_hosting_access(grant_target)
            migrate.run("closed", ROOT, config, True)
            sql('ALTER TABLE public.github_installations ALTER COLUMN "githubAppId" TYPE text;', database)
            with self.assertRaisesRegex(migrate.Refusal, "hosting-schema-mismatch"):
                migrate.run("closed", ROOT, config, True)
            sql('ALTER TABLE public.github_installations ALTER COLUMN "githubAppId" TYPE bigint USING NULL;', database)
            sql('INSERT INTO public.runtime_dispatch_outbox VALUES (now());', database)
            with self.assertRaisesRegex(migrate.Refusal, "unsettled-dispatch"):
                migrate.run("settled", ROOT, config, True)


@unittest.skipUnless(os.getenv("CLOUDPILOT_DISPOSABLE_FIXTURE") == "yes" and os.getenv("FIXTURE_POSTGRES_PORT")
                     and os.getenv("FIXTURE_PRISMA_NODE"), "requires disposable PostgreSQL and the pinned Prisma CLI")
class LivePrismaRecoveryTests(unittest.TestCase):
    def test_real_prisma_42501_manual_repair_and_resolve_preserve_both_ledger_rows(self):
        port = int(os.environ["FIXTURE_POSTGRES_PORT"])
        node = os.environ["FIXTURE_PRISMA_NODE"]
        suffix = uuid4().hex[:10]
        database = "recovery_" + suffix
        executor, owner, api, worker = (kind + "_" + suffix for kind in ("executor", "owner", "api", "worker"))
        env = dict(migrate.ENV, PGHOST="127.0.0.1", PGPORT=str(port))

        def sql(statement, db="fixture", role="postgres", password="fixture-admin"):
            return subprocess.run(["/usr/bin/psql", "-XwqAt", "-F", "|", "-v", "ON_ERROR_STOP=1"],
                                  env=dict(env, PGDATABASE=db, PGUSER=role, PGPASSWORD=password),
                                  input=statement, text=True, capture_output=True, timeout=10, check=True).stdout.strip()

        for role in (executor, owner, api, worker):
            sql(f"CREATE ROLE {role} LOGIN PASSWORD 'fixture-recovery';")
            self.addCleanup(sql, f"DROP ROLE {role};")
        sql(f"CREATE DATABASE {database} OWNER {executor};")
        self.addCleanup(sql, f"DROP DATABASE {database};")
        sql(f"GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO {executor};", database)
        with tempfile.TemporaryDirectory() as directory:
            release = Path(directory)
            (release / "node_modules").symlink_to(ROOT / "node_modules", target_is_directory=True)
            package = release / "packages/database"
            schema = package / "prisma"
            migrations = schema / "migrations"
            source = ROOT / "packages/database/prisma"
            shutil.copytree(source / "migrations", migrations, ignore=shutil.ignore_patterns(migrate.HOSTING_MIGRATION))
            shutil.copyfile(source / "schema.prisma", schema / "schema.prisma")
            (package / "prisma.config.ts").write_text("""
import { defineConfig, env } from "prisma/config";
export default defineConfig({ schema: "prisma/schema.prisma", migrations: { path: "prisma/migrations" },
  datasource: { url: env("DATABASE_URL") } });
""")

            def prisma(*args):
                return subprocess.run([node, str(release / "node_modules/prisma/build/index.js"), "migrate", *args],
                                      cwd=package, env=dict(os.environ, DATABASE_URL=
                                          f"postgresql://{executor}:fixture-recovery@127.0.0.1:{port}/{database}"),
                                      text=True, capture_output=True, timeout=180)

            baseline = prisma("deploy")
            self.assertEqual(baseline.returncode, 0, baseline.stderr)
            shutil.copytree(source / "migrations" / migrate.HOSTING_MIGRATION, migrations / migrate.HOSTING_MIGRATION)
            sql(f"GRANT USAGE, CREATE ON SCHEMA public TO {owner};"
                f"ALTER TABLE public.github_installations OWNER TO {owner};", database)
            oid, system_id = sql(
                "SELECT oid, (SELECT system_identifier FROM pg_control_system()) FROM pg_database WHERE datname=current_database();",
                database).split("|")
            target = dict(port=port, database=database, user=executor, password="fixture-recovery",
                          database_oid=int(oid), system_identifier=int(system_id), os_user="nobody",
                          admission_epoch=0, api_db_role=api, worker_db_role=worker)
            config = release / "migration.json"
            config.write_text(json.dumps(target))
            config.chmod(0o600)
            with self.assertRaisesRegex(migrate.Refusal, "does-not-own-github-installations"):
                migrate.run("baseline", release, config, True)
            failed = prisma("deploy")
            self.assertNotEqual(failed.returncode, 0)
            self.assertIn("42501", failed.stdout + failed.stderr)
            self.assertEqual(sql("SELECT to_regclass('public.application_routes') IS NOT NULL", database), "t")
            with self.assertRaisesRegex(migrate.Refusal, "target-ledger-mismatch"):
                migrate.run("closed", release, config, True)

            where = "WHERE migration_name = '" + migrate.HOSTING_MIGRATION + "'"
            failed_id = sql("SELECT id FROM public._prisma_migrations " + where, database)
            sql('ALTER TABLE public.github_installations ADD COLUMN "githubAppId" bigint,'
                ' ADD COLUMN "lastVerifiedAt" timestamp(3);', database, owner, "fixture-recovery")
            resolved = prisma("resolve", "--applied", migrate.HOSTING_MIGRATION)
            self.assertEqual(resolved.returncode, 0, resolved.stderr)
            before = sql("SELECT id, finished_at IS NOT NULL, rolled_back_at IS NOT NULL "
                         "FROM public._prisma_migrations " + where + " ORDER BY started_at, id", database).splitlines()
            self.assertEqual(len(before), 2)
            self.assertIn(f"{failed_id}|f|t", before)
            self.assertTrue(any(row.endswith("|t|f") for row in before))
            with self.assertRaisesRegex(migrate.Refusal, "hosting-grants-mismatch"):
                migrate.run("closed", release, config, True)
            migrate.grant_hosting_access(target)
            migrate.run("closed", release, config, True)
            migrate.run("settled", release, config, True)
            after = sql("SELECT id, finished_at IS NOT NULL, rolled_back_at IS NOT NULL "
                        "FROM public._prisma_migrations " + where + " ORDER BY started_at, id", database).splitlines()
            self.assertEqual(after, before)


if __name__ == "__main__":
    unittest.main()
