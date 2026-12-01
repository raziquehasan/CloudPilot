"""Disposable database/Redis rehearsal for durable dispatch roles."""
import os
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS = ROOT / "packages/database/prisma/migrations"
ADMISSION = MIGRATIONS / "20261201160000_maintenance_admission/migration.sql"
DISPATCH = MIGRATIONS / "20261201170000_durable_runtime_dispatch/migration.sql"
INTENT = "10000000-0000-4000-8000-000000000001"
RECOVERY = "10000000-0000-4000-8000-000000000002"
RUNTIME = "10000000-0000-4000-8000-000000000003"
DEPLOYMENT = "10000000-0000-4000-8000-000000000004"
WORKSPACE = "10000000-0000-4000-8000-000000000005"
PROJECT = "10000000-0000-4000-8000-000000000006"
BUILD = "10000000-0000-4000-8000-000000000007"


@unittest.skipUnless(os.getenv("CLOUDPILOT_DISPOSABLE_FIXTURE") == "yes", "disposable data services required")
class DispatchRoles(unittest.TestCase):
    def pg(self, sql, db="dispatch_fixture"):
        return subprocess.check_output(
            ["psql", "-XqAt", "-h", "127.0.0.1", "-p", os.environ["FIXTURE_POSTGRES_PORT"],
             "-U", "postgres", "-d", db, "-v", "ON_ERROR_STOP=1"],
            input=sql, text=True, stderr=subprocess.DEVNULL, timeout=10,
            env={**os.environ, "PGPASSWORD": "fixture-admin"},
        ).strip()

    def test_dispatch_migration_and_legacy_containment(self):
        self.pg("CREATE DATABASE dispatch_fixture;", "fixture")
        self.pg(f"""
CREATE TABLE deployment_runtime_instances (
  id uuid PRIMARY KEY, "workspaceId" uuid, "projectId" uuid, "deploymentId" uuid,
  UNIQUE ("workspaceId", "projectId", "deploymentId", id)
);
INSERT INTO deployment_runtime_instances VALUES ('{RUNTIME}','{WORKSPACE}','{PROJECT}','{DEPLOYMENT}');
CREATE TABLE deployment_recovery_attempts (id uuid PRIMARY KEY, trigger text, status text);
INSERT INTO deployment_recovery_attempts VALUES ('{RECOVERY}','MANUAL','REQUESTED');
CREATE TABLE legacy_accepts (id bigint PRIMARY KEY);
""")
        self.pg(ADMISSION.read_text() + DISPATCH.read_text())
        self.pg("""
CREATE ROLE dispatch_api;
CREATE ROLE dispatch_operator;
CREATE ROLE dispatch_worker;
CREATE ROLE dispatch_publisher;
CREATE ROLE dispatch_observer;
CREATE ROLE dispatch_legacy;
GRANT EXECUTE ON FUNCTION cloudpilot_admit_work() TO dispatch_api;
GRANT EXECUTE ON FUNCTION cloudpilot_set_maintenance(boolean,bigint,uuid,text) TO dispatch_operator;
GRANT INSERT, SELECT ON runtime_lifecycle_intents, runtime_dispatch_outbox TO dispatch_api;
GRANT SELECT, UPDATE(state,"issuedContainerId","sourceStartedAt") ON runtime_lifecycle_intents TO dispatch_worker;
GRANT SELECT ON runtime_lifecycle_intents TO dispatch_publisher;
GRANT SELECT, UPDATE("nextAttemptAt") ON runtime_dispatch_outbox TO dispatch_publisher;
GRANT SELECT ON runtime_lifecycle_intents, runtime_dispatch_outbox TO dispatch_observer;
GRANT INSERT ON legacy_accepts TO dispatch_legacy;
""")
        self.assertEqual(self.pg(f"SELECT count(*) FROM runtime_dispatch_outbox WHERE \"recoveryId\"='{RECOVERY}'"), "1")
        api = "SET SESSION AUTHORIZATION dispatch_api;"
        operator = "SET SESSION AUTHORIZATION dispatch_operator;"
        self.assertEqual(self.pg(api + "SELECT cloudpilot_admit_work()"), "f")
        self.assertEqual(self.pg(operator + """
SELECT cloudpilot_set_maintenance(true,0,'20000000-0000-4000-8000-000000000001','fixture-open')
"""), "1")
        accept = f"""
INSERT INTO runtime_lifecycle_intents
(id,"workspaceId","projectId","deploymentId","runtimeInstanceId","buildId","idempotencyKey",action)
SELECT '{INTENT}','{WORKSPACE}','{PROJECT}','{DEPLOYMENT}','{RUNTIME}','{BUILD}','fixture-key','restart'
WHERE cloudpilot_admit_work() ON CONFLICT DO NOTHING;
INSERT INTO runtime_dispatch_outbox (id,"intentId")
SELECT id,id FROM runtime_lifecycle_intents WHERE id='{INTENT}' ON CONFLICT DO NOTHING;
"""
        self.pg(api + "BEGIN;" + accept + "ROLLBACK;")
        self.assertEqual(self.pg("SELECT count(*) FROM runtime_lifecycle_intents"), "0")
        self.pg(api + "BEGIN;" + accept + "COMMIT;")
        self.pg(api + "BEGIN;" + accept + "COMMIT;")
        self.assertEqual(self.pg("SELECT count(*) FROM runtime_lifecycle_intents"), "1")
        self.assertEqual(self.pg("SELECT count(*) FROM runtime_dispatch_outbox"), "2")
        self.pg(operator + """
SELECT cloudpilot_set_maintenance(false,1,'20000000-0000-4000-8000-000000000002','fixture-close')
""")
        self.assertEqual(self.pg(api + "SELECT cloudpilot_admit_work()"), "f")
        for role, sql in (
            ("dispatch_observer", "DELETE FROM runtime_dispatch_outbox"),
            ("dispatch_publisher", "UPDATE runtime_lifecycle_intents SET state='SUCCEEDED'"),
            ("dispatch_worker", "INSERT INTO runtime_dispatch_outbox(id) VALUES (gen_random_uuid())"),
            ("dispatch_api", "UPDATE runtime_lifecycle_intents SET state='SUCCEEDED'"),
        ):
            with self.assertRaises(subprocess.CalledProcessError):
                self.pg(f"SET SESSION AUTHORIZATION {role};" + sql)
        self.assertEqual(self.pg("""
SELECT count(*) FROM pg_class c, LATERAL aclexplode(relacl) a
WHERE c.relname IN ('runtime_lifecycle_intents','runtime_dispatch_outbox') AND a.grantee=0
"""), "0")
        worker = "SET SESSION AUTHORIZATION dispatch_worker;"
        issue = "UPDATE runtime_lifecycle_intents SET state='ISSUING' WHERE state='PENDING' RETURNING state"
        self.assertEqual(self.pg(worker + issue), "ISSUING")
        self.assertEqual(self.pg(worker + issue), "")
        self.pg(worker + "UPDATE runtime_lifecycle_intents SET state='SUCCEEDED' WHERE state='ISSUING'")
        self.pg("SET SESSION AUTHORIZATION dispatch_publisher; UPDATE runtime_dispatch_outbox SET \"nextAttemptAt\"=NULL")
        self.pg("SET SESSION AUTHORIZATION dispatch_legacy; INSERT INTO legacy_accepts VALUES (1)")
        self.pg("REVOKE INSERT ON legacy_accepts FROM dispatch_legacy")
        with self.assertRaises(subprocess.CalledProcessError):
            self.pg("SET SESSION AUTHORIZATION dispatch_legacy; INSERT INTO legacy_accepts VALUES (2)")

    def test_redis_fixture_writer_isolation(self):
        prefix = "fixture-dispatch:"
        args = ["redis-cli", "-h", "127.0.0.1", "-p", os.environ["FIXTURE_REDIS_PORT"], "--raw"]

        def redis(*values, identity=None):
            auth = [] if identity is None else ["--user", identity]
            environment = os.environ.copy()
            if identity:
                environment["REDISCLI_AUTH"] = "disposable-password"
            return subprocess.check_output([*args, *auth, *values], text=True, timeout=5,
                                           env=environment, stderr=subprocess.DEVNULL).strip()

        try:
            for role, rules in (
                ("dispatch-publisher", ("+set",)),
                ("dispatch-worker", ("+get",)),
                ("dispatch-observer", ("+exists",)),
                ("dispatch-legacy", ("+set",)),
            ):
                self.assertEqual(redis("ACL", "SETUSER", role, "on", ">disposable-password",
                                       f"~{prefix}*", "-@all", *rules), "OK")
            self.assertEqual(redis("SET", prefix + "job", "intent", "NX", identity="dispatch-publisher"), "OK")
            self.assertEqual(redis("SET", prefix + "job", "other", "NX", identity="dispatch-publisher"), "")
            self.assertEqual(redis("GET", prefix + "job", identity="dispatch-worker"), "intent")
            self.assertEqual(redis("EXISTS", prefix + "job", identity="dispatch-observer"), "1")
            self.assertIn("NOPERM", redis("SET", prefix + "job", "blocked", identity="dispatch-observer"))
            self.assertEqual(redis("ACL", "SETUSER", "dispatch-legacy", "off", "-@all"), "OK")
            # Check impersonation is denied even if redis-cli tries to fall back
            # to an already authenticated default user after a failed AUTH.
            self.assertNotEqual(redis("ACL", "DRYRUN", "dispatch-legacy", "SET", prefix + "job", "blocked"), "OK")
        finally:
            redis("ACL", "DELUSER", "dispatch-publisher", "dispatch-worker", "dispatch-observer", "dispatch-legacy")


if __name__ == "__main__":
    unittest.main()
