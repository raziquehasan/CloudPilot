"""Exercise production SQL and Redis ACLs using disposable services."""
import concurrent.futures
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
ROOT = HERE.parents[1]
DB = "submission_fixture"
FIXTURE = os.getenv("CLOUDPILOT_DISPOSABLE_FIXTURE") == "yes"
APP_PASSWORD = "fixture-app-only"
WORKSPACE = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa"
PROJECT = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb"
DEPLOYMENT = "cccccccc-cccc-4ccc-accc-cccccccccccc"
REDIS_USERS = ("fixture_operator", "cloudpilot-api", "cloudpilot-worker",
               "fixture_observer", "fixture_persona", "fixture_metrics")


@unittest.skipUnless(FIXTURE, "disposable services required")
class SubmissionDatabase(unittest.TestCase):
    def query(self, sql, role="postgres", db=DB, application="containment"):
        return subprocess.run(
            ["psql", "-XqAt", "-h", "127.0.0.1", "-p", os.environ["FIXTURE_POSTGRES_PORT"],
             "-U", role, "-d", db, "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose"],
            env=dict(os.environ, PGPASSWORD="fixture-admin" if role == "postgres" else APP_PASSWORD,
                     PGAPPNAME=application), input=sql, text=True, capture_output=True, timeout=15,
        )

    def ok(self, sql, role="postgres", db=DB, application="containment"):
        result = self.query(sql, role, db, application)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout.strip()

    def refuses(self, sql, role, sqlstate):
        result = self.query(sql, role)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn(sqlstate, result.stderr)

    def wait_for(self, name, wait_type):
        for _ in range(75):
            if self.ok(f"SELECT count(*) FROM pg_stat_activity WHERE application_name='{name}' "
                       f"AND wait_event_type='{wait_type}'") == "1":
                return
            time.sleep(.04)
        self.fail(f"{name} did not reach {wait_type}")

    def test_pins_share_protected_admission_drain_and_rollback(self):
        self.ok(f"CREATE DATABASE {DB};", db="fixture")
        migrations = ROOT / "packages/database/prisma/migrations"
        for sql in sorted(migrations.glob("*/migration.sql")):
            self.ok(sql.read_text(encoding="utf-8"))
        for name in ("roles", "fence"):
            self.ok((HERE / f"submission-database-{name}.sql").read_text())
        self.ok(f"""
ALTER ROLE cloudpilot_api LOGIN PASSWORD '{APP_PASSWORD}';
ALTER ROLE cloudpilot_worker LOGIN PASSWORD '{APP_PASSWORD}';
CREATE ROLE fixture_maintenance LOGIN PASSWORD '{APP_PASSWORD}';
CREATE ROLE fixture_observer LOGIN PASSWORD '{APP_PASSWORD}';
CREATE ROLE fixture_legacy LOGIN SUPERUSER PASSWORD '{APP_PASSWORD}';
GRANT EXECUTE ON FUNCTION cloudpilot_set_maintenance(boolean,bigint,uuid,text) TO fixture_maintenance;
GRANT SELECT ON maintenance_admission, maintenance_admission_audit, submission_fence TO fixture_observer;
""")
        self.assertEqual(self.ok("SELECT rolname FROM pg_roles WHERE rolname = current_user", "fixture_legacy"),
                         "fixture_legacy")
        self.ok("ALTER ROLE fixture_legacy NOLOGIN;")
        self.refuses("SELECT 1", "fixture_legacy", "not permitted to log in")
        self.ok(f"""
INSERT INTO workspaces (id, name, slug, "updatedAt") VALUES ('{WORKSPACE}', 'Fixture', 'fixture', now());
INSERT INTO projects (id,"workspaceId",name,slug,"updatedAt") VALUES
  ('{PROJECT}','{WORKSPACE}','Fixture','fixture',now());
""", "cloudpilot_api")

        def insert(trigger):
            return f"""INSERT INTO deployments (id,"workspaceId","projectId",environment,"triggerSource","updatedAt")
              VALUES (gen_random_uuid(),'{WORKSPACE}','{PROJECT}','DEVELOPMENT','{trigger}',now());"""

        for trigger in ("API", "GITHUB_PUSH", "SCHEDULE", "ROLLBACK"):
            self.refuses(insert(trigger), "cloudpilot_api", "55000")
        for table in ("runtime_lifecycle_intents", "deployment_recovery_attempts",
                      "runtime_dispatch_outbox", "application_routes"):
            self.refuses(f"INSERT INTO {table} DEFAULT VALUES;", "cloudpilot_api", "55000")
        for role in ("cloudpilot_api", "cloudpilot_worker"):
            for statement in (
                "SET ROLE postgres", "SET session_replication_role = replica",
                "ALTER TABLE deployments DISABLE TRIGGER cloudpilot_submission_guard",
                "UPDATE maintenance_admission SET open = true", "TRUNCATE maintenance_admission_audit",
                "INSERT INTO maintenance_admission_audit DEFAULT VALUES", "UPDATE submission_fence SET sealed = false",
                "SELECT cloudpilot_set_maintenance(true,0,gen_random_uuid(),'bypass')",
                "CREATE FUNCTION public.bypass() RETURNS int LANGUAGE sql AS 'SELECT 1'",
            ):
                self.refuses(statement, role, "42501")
        self.refuses("UPDATE maintenance_admission SET open = true", "fixture_observer", "42501")
        # The scoped worker observes admission/fence state read-only for
        # sealed-maintenance mode; the API role and all writes stay denied.
        self.assertEqual(self.ok("SELECT count(*) FROM maintenance_admission", "cloudpilot_worker"), "1")
        self.assertEqual(self.ok("SELECT count(*) FROM submission_fence", "cloudpilot_worker"), "1")
        self.refuses("SELECT * FROM maintenance_admission", "cloudpilot_api", "42501")
        self.refuses("SELECT * FROM submission_fence", "cloudpilot_api", "42501")

        open_sql = "SELECT cloudpilot_set_maintenance(true,0,'11111111-1111-4111-8111-111111111111','test-open');"
        close_sql = "SELECT cloudpilot_set_maintenance(false,1,'22222222-2222-4222-8222-222222222222','test-close');"
        self.assertEqual(self.ok(open_sql, "fixture_maintenance"), "1")
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            admitted = pool.submit(self.ok, f"""BEGIN;
INSERT INTO deployments (id,"workspaceId","projectId",environment,"updatedAt")
VALUES ('{DEPLOYMENT}','{WORKSPACE}','{PROJECT}','DEVELOPMENT',now());
SELECT pg_sleep(3); COMMIT;""", "cloudpilot_api", DB, "containment-inflight")
            self.wait_for("containment-inflight", "Timeout")
            closer = pool.submit(self.ok, close_sql, "fixture_maintenance", DB, "containment-closing")
            self.wait_for("containment-closing", "Lock")
            self.refuses(insert("GITHUB_PUSH"), "cloudpilot_api", "55000")
            admitted.result()
            self.assertEqual(closer.result(), "2")
        self.assertEqual(self.ok(close_sql, "fixture_maintenance"), "2")

        def outbox(event, job):
            return f"""INSERT INTO deployment_outbox_events
              ("workspaceId","projectId","deploymentId","eventType","jobId","updatedAt")
              VALUES ('{WORKSPACE}','{PROJECT}','{DEPLOYMENT}','{event}','{job}',now());"""

        self.refuses(outbox("DEPLOYMENT_REQUESTED", "closed"), "cloudpilot_api", "55000")
        self.ok(outbox("BUILD_REQUESTED", "accepted-build"), "cloudpilot_worker")
        self.ok("UPDATE deployment_outbox_events SET status='PUBLISHED'", "cloudpilot_api")
        seal = (HERE / "submission-database-seal.sql").read_text()
        self.ok("\\set epoch 2\n\\set sealed true\n" + seal)
        check = (HERE / "submission-database-check.sql").read_text()
        self.assertEqual(self.ok(check, "fixture_observer").splitlines(),
                         ["admission_epoch|2", "enabled_guards|16", "isolated_app_roles|2"])
        self.refuses(outbox("RUNTIME_REQUESTED", "frozen"), "cloudpilot_worker", "55000")
        self.refuses("UPDATE deployment_outbox_events SET status='PENDING'", "cloudpilot_api", "55000")
        reopen = "SELECT cloudpilot_set_maintenance(true,2,gen_random_uuid(),'rollback-reopen');"
        self.refuses(reopen, "fixture_maintenance", "55000")
        self.ok("\\set epoch 2\n\\set sealed false\n" + seal)
        self.assertEqual(self.ok(reopen, "fixture_maintenance"), "3")
        self.ok(insert("ROLLBACK"), "cloudpilot_api")
        self.assertEqual(self.ok("SELECT count(*) FROM maintenance_admission_audit", "fixture_observer"), "3")


@unittest.skipUnless(FIXTURE and os.getenv("CONTAINMENT_REDIS_PORT"), "disposable Redis ACL instance required")
class SubmissionRedis(unittest.TestCase):
    def call(self, user, *commands):
        redis = ["redis-cli", "--json", "-h", "127.0.0.1"]
        port = os.environ["CONTAINMENT_REDIS_PORT"]
        auth = {"REDISCLI_AUTH": f"fixture-{user}"} if user else {}
        container = os.getenv("CONTAINMENT_REDIS_CONTAINER")
        if container:
            env = [f"--env={key}={value}" for key, value in auth.items()]
            redis = ["docker", "exec", *env, container, *redis]
            port = "6379"
        if user:
            redis += ["--user", user]
        result = subprocess.check_output([*redis, "-p", port, *commands], text=True,
                                         env=dict(os.environ, **auth), timeout=8)
        if result.startswith("error:"):
            return False
        return json.loads(result)

    def queue(self, mode):
        subprocess.run(["node", "--import", "tsx", str(HERE / "cloudpilot-submission-redis.fixture.mjs"), mode],
                       check=True, timeout=25, cwd=ROOT)

    def test_real_bullmq_permissions_and_reversible_seal(self):
        tool = runpy.run_path(str(HERE / "cloudpilot-submission-redis.py"))
        administrator = REDIS_USERS[0]
        for user in REDIS_USERS:
            self.assertEqual(self.call(None, "ACL", "SETUSER", user, "on", f">fixture-{user}"), "OK")
        self.assertEqual(self.call(None, "ACL", "SETUSER", administrator, "allkeys", "allchannels", "+@all"), "OK")

        def call(*commands):
            return self.call(administrator, *commands)

        self.assertEqual(call("ACL", "SETUSER", "default", "reset"), "OK")
        config = {"observer": "fixture_observer", "persona": "fixture_persona",
                  "metrics": "fixture_metrics",
                  "queue_prefix": "fixture-submission", "log_prefix": "fixture-submission-logs"}

        def verify_metrics():
            for section in ("server", "clients", "memory", "stats"):
                self.assertEqual(self.call(administrator, "ACL", "DRYRUN",
                                           "fixture_metrics", "INFO", section), "OK")
            for command in (("INFO",), ("GET", "fixture-submission:deployment:wait"),
                            ("SET", "fixture-submission:deployment:wait", "probe"),
                            ("EVAL", "return 1", "0"), ("FLUSHALL",),
                            ("CONFIG", "GET", "maxmemory"), ("ACL", "LIST")):
                self.assertNotEqual(self.call(administrator, "ACL", "DRYRUN",
                                              "fixture_metrics", *command), "OK")
            self.assertFalse(self.call("fixture_metrics", "GET",
                                       "fixture-submission:deployment:wait"))
            self.assertFalse(self.call("fixture_metrics", "PING"))

        def verify_log_topics():
            pattern = f"{config['log_prefix']}:deployment:*"
            channel = f"{config['log_prefix']}:deployment:fixture"
            self.assertEqual(call("ACL", "DRYRUN", "cloudpilot-api", "PSUBSCRIBE", pattern), "OK")
            self.assertEqual(call("ACL", "DRYRUN", "cloudpilot-worker", "PUBLISH", channel, "fixture"), "OK")
            self.assertNotEqual(call("ACL", "DRYRUN", "cloudpilot-api", "PSUBSCRIBE", "other:deployment:*"), "OK")
            self.assertNotEqual(call("ACL", "DRYRUN", "cloudpilot-worker", "PSUBSCRIBE", pattern), "OK")
            self.assertNotEqual(call("ACL", "DRYRUN", "fixture_observer", "PSUBSCRIBE", pattern), "OK")
            self.assertNotEqual(call("ACL", "DRYRUN", "fixture_persona", "PSUBSCRIBE", pattern), "OK")

        with tempfile.TemporaryDirectory() as scratch:
            receipt = Path(scratch) / "state.sha256"
            with patch.dict(tool["ACL"], secret=lambda path: path.read_text().strip()):
                tool["apply"](call, config, administrator, "open", receipt)
                verify_log_topics()
                verify_metrics()
                self.queue("drain")
                tool["apply"](call, config, administrator, "sealed", receipt)
                self.assertEqual(call("ACL", "LOAD"), "OK")
                tool["verify"](call, config, administrator, "sealed", receipt)
                verify_log_topics()
                verify_metrics()
                self.queue("sealed")
                self.assertEqual(self.call("fixture_observer", "LLEN", "fixture-submission:deployment:wait"), 0)
                persona_acl = tool["ACL"]["verify_acl"]
                with patch.dict(persona_acl.__globals__, redis_call=lambda target, *args: self.call(target[2], *args)):
                    persona_acl(
                        ("127.0.0.1", 6379, "fixture_persona", "fixture-fixture_persona"),
                        ("127.0.0.1", 6379, administrator, f"fixture-{administrator}"),
                    )
                # Effective ACL drift invalidates the checked receipt.
                self.assertEqual(call("ACL", "SETUSER", "cloudpilot-api", "+lpush",
                                      "~fixture-submission:deployment:*"), "OK")
                with self.assertRaises(ValueError):
                    tool["verify"](call, config, administrator, "sealed", receipt)
                tool["apply"](call, config, administrator, "open", receipt)
                self.queue("drain")


if __name__ == "__main__":
    unittest.main()
