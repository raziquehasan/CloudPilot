"""Exercise the actual maintenance migration and strict report on disposable PostgreSQL."""
import concurrent.futures
import importlib.util
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
MIGRATION = (HERE.parents[1] / "packages/database/prisma/migrations/"
             "20261201160000_maintenance_admission/migration.sql")
spec = importlib.util.spec_from_file_location("strict", HERE / "cloudpilot-strict-observer.py")
strict = importlib.util.module_from_spec(spec)
spec.loader.exec_module(strict)
fixture = runpy.run_path(str(HERE / "cloudpilot-record-reconciliation.test.py"))


@unittest.skipUnless(os.environ.get("CLOUDPILOT_DISPOSABLE_FIXTURE") == "yes", "disposable Postgres required")
class MaintenanceTests(unittest.TestCase):
    port = os.environ.get("FIXTURE_POSTGRES_PORT")

    def query(self, sql, database="fixture", name="phase584"):
        return subprocess.check_output(
            ["psql", "-XqAt", "-h", "127.0.0.1", "-p", self.port, "-U", "postgres",
             "-d", database, "-v", "ON_ERROR_STOP=1"],
            env=dict(os.environ, PGPASSWORD="fixture-admin", PGAPPNAME=name),
            input=sql, text=True, stderr=subprocess.DEVNULL, timeout=12,
        ).strip()

    def wait_for(self, name, event):
        for _ in range(100):
            if self.query(f"SELECT count(*) FROM pg_stat_activity WHERE application_name='{name}' "
                          f"AND wait_event_type='{event}'") == "1":
                return
            time.sleep(0.02)
        self.fail("expected lock state missing")

    def test_gate_bootstrap_race_timeouts_audit_and_privileges(self):
        self.query(MIGRATION.read_text())
        self.query("""
CREATE ROLE gate_app;
CREATE ROLE gate_operator;
GRANT EXECUTE ON FUNCTION public.cloudpilot_admit_work() TO gate_app;
GRANT EXECUTE ON FUNCTION public.cloudpilot_set_maintenance(boolean,bigint,uuid,text) TO gate_operator;
CREATE TABLE gate_fixture_work (id int PRIMARY KEY);
GRANT INSERT ON TABLE gate_fixture_work TO gate_app;
""")
        admit = "SET SESSION AUTHORIZATION gate_app; SELECT public.cloudpilot_admit_work();"
        transition = "SELECT public.cloudpilot_set_maintenance"
        open_sql = f"{transition}(true,0,'00000000-0000-0000-0000-000000000001','fixture-open');"
        close_sql = f"{transition}(false,1,'00000000-0000-0000-0000-000000000002','fixture-close');"
        operator = "SET SESSION AUTHORIZATION gate_operator; SET statement_timeout='5s';"
        self.assertEqual(self.query(admit), "f")
        with self.assertRaises(subprocess.CalledProcessError):
            self.query("SET SESSION AUTHORIZATION gate_app;" + open_sql)
        self.assertEqual(self.query(operator + open_sql), "1")
        self.assertEqual(self.query(operator + open_sql), "1")
        self.assertEqual(self.query(admit), "t")
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            running = pool.submit(
                self.query, "BEGIN;" + admit + "INSERT INTO gate_fixture_work VALUES (1); SELECT pg_sleep(3); COMMIT;",
                "fixture", "gate-inflight",
            )
            self.wait_for("gate-inflight", "Timeout")
            with self.assertRaises(subprocess.CalledProcessError):
                self.query(operator + "SET lock_timeout='100ms';" + close_sql)
            closer = pool.submit(self.query, operator + close_sql, "fixture", "gate-closing")
            self.wait_for("gate-closing", "Lock")
            self.assertEqual(self.query(admit), "f")
            self.assertEqual(running.result(), "t")
            self.assertEqual(closer.result(), "2")
        self.assertEqual(self.query(admit), "f")
        self.assertEqual(self.query("SELECT count(*) FROM gate_fixture_work;"), "1")
        self.assertEqual(self.query("SELECT count(*) FROM maintenance_admission_audit WHERE operator='gate_operator';"), "2")
        with self.assertRaises(subprocess.CalledProcessError):
            self.query(operator + close_sql.replace("fixture-close", "changed"))
        # Possession of a direct table grant bypasses the application protocol.
        self.query("SET SESSION AUTHORIZATION gate_app; INSERT INTO gate_fixture_work VALUES (2);")
        self.assertEqual(self.query("SELECT count(*) FROM gate_fixture_work;"), "2")

    def test_strict_observer_effective_public_grants_and_private_report(self):
        database = "strict_observer_fixture"
        self.query(f"CREATE DATABASE {database};")
        self.query(fixture["fixture_schema"]() + fixture["CLEAN"] + f"""
CREATE ROLE strict_reader LOGIN PASSWORD 'fixture-pass';
REVOKE TEMP ON DATABASE {database} FROM PUBLIC;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO strict_reader;
""", database)
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            service, password = root / "service", root / "password"
            service.write_text("[cloudpilot-release-observer]\nhost=127.0.0.1\n"
                               f"port={self.port}\ndbname={database}\nuser=strict_reader\n")
            password.write_text(f"127.0.0.1:{self.port}:{database}:strict_reader:fixture-pass\n")
            service.chmod(0o600)
            password.chmod(0o600)
            with patch.object(strict.observer, "PG_SERVICE", service), patch.object(strict.observer, "PG_PASS", password):
                sql = HERE / "cloudpilot-record-reconciliation.sql"
                result = strict.observe(sql)
                self.assertTrue(result["read_only_primary"])
                strict.save_report(result, root, "report.json")
                report = root / "report.json"
                self.assertEqual(report.stat().st_mode & 0o777, 0o600)
                self.assertEqual(json.loads(report.read_text()), result)
                with self.assertRaises(FileExistsError):
                    strict.save_report(result, root, "report.json")
                self.query("GRANT UPDATE(status) ON deployments TO PUBLIC;", database)
                with self.assertRaisesRegex(strict.observer.Refusal, "observer-privileges"):
                    strict.observe(sql)
                modified = root / "modified.sql"
                modified.write_bytes(sql.read_bytes() + b" ")
                with self.assertRaisesRegex(strict.observer.Refusal, "digest-mismatch"):
                    strict.observe(modified)


if __name__ == "__main__":
    unittest.main()
