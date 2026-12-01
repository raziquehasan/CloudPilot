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
    def pg(self, sql, db="dispatch_fixture", user="postgres", password="fixture-admin"):
        return subprocess.check_output(
            ["psql", "-XqAt", "-h", "127.0.0.1", "-p", os.environ["FIXTURE_POSTGRES_PORT"],
             "-U", user, "-d", db, "-v", "ON_ERROR_STOP=1"],
            input=sql, text=True, stderr=subprocess.DEVNULL, timeout=10,
            env={**os.environ, "PGPASSWORD": password},
        ).strip()

    def as_role(self, role, sql, db="dispatch_fixture"):
        return self.pg(sql, db, role, "dispatch-fixture")

    def test_dispatch_migration_and_legacy_containment(self):
        self.pg("CREATE DATABASE dispatch_fixture;", "fixture")
        self.pg(f"""
CREATE TABLE deployment_runtime_instances (
  id uuid PRIMARY KEY, "workspaceId" uuid, "projectId" uuid, "deploymentId" uuid, "buildId" uuid,
  UNIQUE ("workspaceId", "projectId", "deploymentId", id)
);
INSERT INTO deployment_runtime_instances VALUES ('{RUNTIME}','{WORKSPACE}','{PROJECT}','{DEPLOYMENT}','{BUILD}');
CREATE TABLE deployment_health_states (
  id uuid PRIMARY KEY, "runtimeInstanceId" uuid NOT NULL REFERENCES deployment_runtime_instances(id)
);
INSERT INTO deployment_health_states VALUES (gen_random_uuid(),'{RUNTIME}');
CREATE TABLE deployment_recovery_attempts (
  id uuid PRIMARY KEY, trigger text, status text, "healthStateId" uuid REFERENCES deployment_health_states(id)
);
INSERT INTO deployment_recovery_attempts
SELECT '{RECOVERY}','MANUAL','REQUESTED',id FROM deployment_health_states LIMIT 1;
CREATE TABLE legacy_accepts (id bigint PRIMARY KEY);
""")
        self.pg(ADMISSION.read_text() + DISPATCH.read_text())
        self.pg("""
CREATE ROLE dispatch_api LOGIN PASSWORD 'dispatch-fixture';
CREATE ROLE dispatch_operator LOGIN PASSWORD 'dispatch-fixture';
CREATE ROLE dispatch_worker LOGIN PASSWORD 'dispatch-fixture';
CREATE ROLE dispatch_publisher LOGIN PASSWORD 'dispatch-fixture';
CREATE ROLE dispatch_observer LOGIN PASSWORD 'dispatch-fixture';
CREATE ROLE dispatch_legacy_pin13 LOGIN PASSWORD 'dispatch-fixture';
CREATE ROLE dispatch_legacy_pin14 LOGIN PASSWORD 'dispatch-fixture';
GRANT EXECUTE ON FUNCTION cloudpilot_admit_work() TO dispatch_api;
GRANT EXECUTE ON FUNCTION cloudpilot_set_maintenance(boolean,bigint,uuid,text) TO dispatch_operator;
GRANT INSERT, SELECT ON runtime_lifecycle_intents, runtime_dispatch_outbox TO dispatch_api;
GRANT SELECT, UPDATE(state,"issuedContainerId","sourceStartedAt") ON runtime_lifecycle_intents TO dispatch_worker;
GRANT SELECT ON runtime_lifecycle_intents, runtime_dispatch_outbox,
  deployment_recovery_attempts, deployment_health_states, deployment_runtime_instances
  TO dispatch_publisher;
GRANT SELECT, UPDATE("nextAttemptAt") ON runtime_dispatch_outbox TO dispatch_publisher;
GRANT SELECT ON runtime_lifecycle_intents, runtime_dispatch_outbox,
  deployment_recovery_attempts, deployment_health_states, deployment_runtime_instances
  TO dispatch_observer;
GRANT INSERT ON legacy_accepts TO dispatch_legacy_pin13, dispatch_legacy_pin14;
""")
        self.assertEqual(self.pg(f"SELECT count(*) FROM runtime_dispatch_outbox WHERE \"recoveryId\"='{RECOVERY}'"), "1")
        identities = ("dispatch_api", "dispatch_worker", "dispatch_operator",
                      "dispatch_publisher", "dispatch_observer")
        role_list = ",".join(f"'{role}'" for role in identities)
        self.assertEqual(self.pg(f"""
SELECT count(*) FROM pg_roles
WHERE rolname IN ({role_list}) AND rolcanlogin AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb
"""), "5")
        self.assertEqual(self.pg(f"""
SELECT count(*) FROM pg_auth_members
WHERE member IN (SELECT oid FROM pg_roles WHERE rolname IN ({role_list}))
"""), "0")
        self.assertEqual(self.as_role("dispatch_api", "SELECT cloudpilot_admit_work()"), "f")
        self.assertEqual(self.as_role("dispatch_operator", """
SELECT cloudpilot_set_maintenance(true,0,'20000000-0000-4000-8000-000000000001','fixture-open')
"""), "1")
        # A committed retry is idempotent only for the same operator request.
        self.assertEqual(self.as_role("dispatch_operator", """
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
        self.as_role("dispatch_api", "BEGIN;" + accept + "ROLLBACK;")
        self.assertEqual(self.pg("SELECT count(*) FROM runtime_lifecycle_intents"), "0")
        self.as_role("dispatch_api", "BEGIN;" + accept + "COMMIT;")
        self.as_role("dispatch_api", "BEGIN;" + accept + "COMMIT;")
        self.assertEqual(self.pg("SELECT count(*) FROM runtime_lifecycle_intents"), "1")
        self.assertEqual(self.pg("SELECT count(*) FROM runtime_dispatch_outbox"), "2")
        self.as_role("dispatch_operator", """
SELECT cloudpilot_set_maintenance(false,1,'20000000-0000-4000-8000-000000000002','fixture-close')
""")
        self.assertEqual(self.as_role("dispatch_api", "SELECT cloudpilot_admit_work()"), "f")
        self.assertEqual(self.as_role("dispatch_api", accept + "SELECT count(*) FROM runtime_lifecycle_intents"), "1")

        # Either legacy pin can bypass the database lock until external containment
        # removes its independent writer permission.
        self.as_role("dispatch_legacy_pin13", "INSERT INTO legacy_accepts VALUES (1)")
        self.as_role("dispatch_legacy_pin14", "INSERT INTO legacy_accepts VALUES (2)")
        self.assertEqual(self.pg("SELECT count(*) FROM legacy_accepts"), "2")
        self.pg("REVOKE INSERT ON legacy_accepts FROM dispatch_legacy_pin13, dispatch_legacy_pin14")
        for legacy in ("dispatch_legacy_pin13", "dispatch_legacy_pin14"):
            with self.assertRaises(subprocess.CalledProcessError):
                self.as_role(legacy, "INSERT INTO legacy_accepts VALUES (3)")

        # CLOSED does not block publication, execution, or observation of accepted work.
        self.as_role("dispatch_publisher", "UPDATE runtime_dispatch_outbox SET \"nextAttemptAt\"=NULL")
        self.assertEqual(self.as_role("dispatch_worker", """
UPDATE runtime_lifecycle_intents SET state='ISSUING' WHERE state='PENDING' RETURNING state
"""), "ISSUING")
        self.assertEqual(self.as_role("dispatch_observer", "SELECT count(*) FROM runtime_lifecycle_intents"), "1")

        for role, sql in (
            ("dispatch_observer", "DELETE FROM runtime_dispatch_outbox"),
            ("dispatch_publisher", "UPDATE runtime_lifecycle_intents SET state='SUCCEEDED'"),
            ("dispatch_worker", "INSERT INTO runtime_dispatch_outbox(id) VALUES (gen_random_uuid())"),
            ("dispatch_api", "UPDATE runtime_lifecycle_intents SET state='SUCCEEDED'"),
            ("dispatch_operator", "SELECT * FROM runtime_lifecycle_intents"),
        ):
            with self.assertRaises(subprocess.CalledProcessError):
                self.as_role(role, sql)
        self.assertEqual(self.pg("""
SELECT count(*) FROM (
  SELECT a.grantee FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
  WHERE c.relname IN ('runtime_lifecycle_intents','runtime_dispatch_outbox') AND a.grantee=0
  UNION ALL
  SELECT a.grantee FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
  WHERE p.proname IN ('cloudpilot_admit_work','cloudpilot_set_maintenance') AND a.grantee=0
) public_acl
"""), "0")
        self.assertEqual(self.pg("""
SELECT has_table_privilege('dispatch_api','runtime_lifecycle_intents','INSERT')::text || '|' ||
       has_table_privilege('dispatch_api','runtime_lifecycle_intents','UPDATE')::text || '|' ||
       has_column_privilege('dispatch_worker','runtime_lifecycle_intents','state','UPDATE')::text || '|' ||
       has_table_privilege('dispatch_worker','runtime_dispatch_outbox','INSERT')::text || '|' ||
       has_column_privilege('dispatch_publisher','runtime_dispatch_outbox','nextAttemptAt','UPDATE')::text || '|' ||
       has_table_privilege('dispatch_publisher','runtime_lifecycle_intents','UPDATE')::text || '|' ||
       has_table_privilege('dispatch_observer','runtime_dispatch_outbox','SELECT')::text || '|' ||
       has_table_privilege('dispatch_observer','runtime_dispatch_outbox','DELETE')::text || '|' ||
       has_function_privilege('dispatch_operator','cloudpilot_set_maintenance(boolean,bigint,uuid,text)','EXECUTE')::text || '|' ||
       has_function_privilege('dispatch_operator','cloudpilot_admit_work()','EXECUTE')::text
"""), "true|false|true|false|true|false|true|false|true|false")
        self.as_role("dispatch_worker", "UPDATE runtime_lifecycle_intents SET state='SUCCEEDED' WHERE state='ISSUING'")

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
            self.assertEqual(redis("SET", prefix + "legacy", "bypassed-admission", identity="dispatch-legacy"), "OK")
            self.assertEqual(redis("GET", prefix + "legacy", identity="dispatch-worker"), "bypassed-admission")
            self.assertEqual(redis("ACL", "SETUSER", "dispatch-legacy", "off", "-@all"), "OK")
            # Check impersonation is denied even if redis-cli tries to fall back
            # to an already authenticated default user after a failed AUTH.
            self.assertNotEqual(redis("ACL", "DRYRUN", "dispatch-legacy", "SET", prefix + "job", "blocked"), "OK")
        finally:
            redis("ACL", "DELUSER", "dispatch-publisher", "dispatch-worker", "dispatch-observer", "dispatch-legacy")


if __name__ == "__main__":
    unittest.main()
