"""Exercise aggregate reconciliation against disposable PostgreSQL."""
import json
import os
from pathlib import Path
import re
import subprocess
import unittest

HERE = Path(__file__).resolve().parent
REPORT = (HERE / "cloudpilot-record-reconciliation.sql").read_text()
SCHEMA = (HERE.parents[1] / "packages" / "database" / "prisma" / "schema.prisma").read_text()


def fixture_schema():
    # Use the real Prisma types but omit uniqueness/FKs so the fixture can
    # model corruption, including cases normally prevented by constraints.
    enums = dict(re.findall(r"^enum (\w+) \{\n(.*?)^}", SCHEMA, flags=re.M | re.S))
    models = dict(re.findall(r"^model (\w+) \{\n(.*?)^}", SCHEMA, flags=re.M | re.S))
    tables = set(re.findall(r"public\.(\w+)", REPORT))
    fields = set(re.findall(r'"([A-Za-z]\w*)"', REPORT)) | {"id", "generation", "status", "environment", "value"}
    statements = []
    used = set()
    scalars = {"String": "text", "Int": "integer", "BigInt": "bigint", "DateTime": "timestamp"}
    for body in models.values():
        mapping = re.search(r'@@map\("(\w+)"\)', body)
        if not mapping or mapping[1] not in tables:
            continue
        table = mapping[1]
        used.add(table)
        columns = []
        for match in re.finditer(r"^\s+(\w+)\s+(\w+)(\??)(?=\s|$)([^\n]*)", body, flags=re.M):
            name, kind, nullable, attributes = match.groups()
            if name not in fields:
                continue
            if kind in enums:
                column_type = f'"{kind}"'
                if kind not in used:
                    values = ", ".join(repr(line.split()[0]) for line in enums[kind].splitlines() if line.strip())
                    statements.append(f'CREATE TYPE "{kind}" AS ENUM ({values});')
                    used.add(kind)
            else:
                column_type = "uuid" if "@db.Uuid" in attributes else scalars[kind]
            columns.append(f'"{name}" {column_type}' + ("" if nullable else " NOT NULL"))
        statements.append(f"CREATE TABLE {table} ({', '.join(columns)});")
    if not tables.issubset(used):
        raise AssertionError("missing fixture table")
    return "\n".join(statements)


CLEAN = """
INSERT INTO projects (id, "workspaceId") VALUES (md5('project')::uuid, md5('workspace')::uuid);
INSERT INTO deployments (id, "workspaceId", "projectId", status, environment, "commitSha", "queueJobId", "idempotencyKey")
VALUES (md5('deployment')::uuid, md5('workspace')::uuid, md5('project')::uuid, 'STOPPED', 'PRODUCTION', 'fixture-sha', 'fixture-job', 'fixture-key');
INSERT INTO deployment_source_preparations (id, "workspaceId", "projectId", "deploymentId", status, "resolvedCommitSha")
SELECT md5('source')::uuid, "workspaceId", "projectId", id, 'READY', "commitSha" FROM deployments;
INSERT INTO deployment_builds (id, "workspaceId", "projectId", "deploymentId", "sourcePreparationId", status, "resolvedCommitSha", "buildAttempt")
SELECT md5('build')::uuid, "workspaceId", "projectId", "deploymentId", id, 'SUCCEEDED', "resolvedCommitSha", 1 FROM deployment_source_preparations;
INSERT INTO deployment_runtime_instances (id, "workspaceId", "projectId", "deploymentId", "buildId", status, "runtimeAttempt")
SELECT md5('runtime')::uuid, "workspaceId", "projectId", "deploymentId", id, 'STOPPED', 1 FROM deployment_builds;
INSERT INTO deployment_outbox_events (id, "workspaceId", "projectId", "deploymentId", "eventType", "jobId", status, "publishedAt")
SELECT md5('outbox')::uuid, "workspaceId", "projectId", id, 'DEPLOYMENT_REQUESTED', "queueJobId", 'PUBLISHED', '2026-01-01' FROM deployments;
INSERT INTO deployment_log_sequences ("workspaceId", "deploymentId", value)
SELECT "workspaceId", id, 12 FROM deployments;
INSERT INTO deployment_log_notification_outbox (id, "workspaceId", "projectId", "deploymentId", "fromSequence", "toSequence", status, "publishedAt")
SELECT md5('log')::uuid, "workspaceId", "projectId", id, 10, 12, 'PUBLISHED', '2026-01-01' FROM deployments;
INSERT INTO deployment_health_states ("workspaceId", "projectId", "deploymentId", "runtimeInstanceId", generation, status)
SELECT "workspaceId", "projectId", "deploymentId", id, 2, 'UNKNOWN' FROM deployment_runtime_instances;
INSERT INTO deployment_health_checks (id, "workspaceId", "projectId", "deploymentId", "runtimeInstanceId", generation)
SELECT md5('check')::uuid, "workspaceId", "projectId", "deploymentId", "runtimeInstanceId", generation FROM deployment_health_states;
INSERT INTO deployment_recovery_attempts (id, "workspaceId", "projectId", "deploymentId", "runtimeInstanceId", generation, "idempotencyKey", status)
SELECT md5('recovery')::uuid, "workspaceId", "projectId", "deploymentId", "runtimeInstanceId", generation, md5('key')::uuid, 'SUCCEEDED' FROM deployment_health_states;
"""


@unittest.skipUnless(os.environ.get("CLOUDPILOT_DISPOSABLE_FIXTURE") == "yes", "disposable Postgres required")
class ReconciliationTest(unittest.TestCase):
    def test_consistent_and_inconsistent_records(self):
        args = ["psql", "-XqAt", "-h", "127.0.0.1", "-p", os.environ["FIXTURE_POSTGRES_PORT"],
                "-U", "postgres", "-v", "ON_ERROR_STOP=1"]
        environment = dict(os.environ, PGPASSWORD="fixture-admin")

        def query(sql, database="reconciliation_fixture"):
            return subprocess.check_output([*args, "-d", database], input=sql, text=True,
                                           env=environment, timeout=15).strip()

        query("CREATE DATABASE reconciliation_fixture;", "fixture")
        query(fixture_schema() + CLEAN + """
CREATE ROLE reconciliation_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO reconciliation_reader;
""")

        def report():
            raw = query("SET ROLE reconciliation_reader;\n" + REPORT)
            self.assertNotIn("fixture-", raw)
            self.assertNotIn("-", raw)
            return json.loads(raw)

        clean = report()
        self.assertTrue(clean["read_only_primary"])
        self.assertTrue(all(n == 0 for n in clean["findings"].values()), clean["findings"])
        self.assertTrue(all(item["expected"] == 1 and item["other"] == 0 for item in clean["cohorts"].values()))
        self.assertTrue(all(item["residual"] == 0 for item in clean["leases"].values()))

        query("""
UPDATE deployments SET "previousDeploymentId" = id;
INSERT INTO deployments SELECT * FROM deployments;
UPDATE deployment_builds SET "resolvedCommitSha" = 'other', "executionLeaseToken" = md5('lease')::uuid;
UPDATE deployment_runtime_instances SET "buildId" = md5('wrong-build')::uuid,
    "executionLeaseExpiresAt" = '2000-01-01';
UPDATE deployment_source_preparations SET "projectId" = md5('wrong-project')::uuid;
UPDATE deployment_outbox_events SET status = 'PENDING';
UPDATE deployment_log_notification_outbox SET "toSequence" = 13;
UPDATE deployment_recovery_attempts SET generation = 4, status = 'REQUESTED';
""")
        changed = report()
        for finding in ("deployment_lineage_invalid", "child_deployment_scope_missing",
                        "build_source_scope_or_commit_mismatch", "runtime_build_scope_missing",
                        "outbox_publication_state_mismatch", "log_notification_range_invalid_or_overlapping",
                        "health_child_generation_missing", "duplicate_deployment_key_groups"):
            self.assertGreater(changed["findings"][finding], 0, finding)
        self.assertEqual(changed["leases"]["builds"]["incomplete"], 1)
        self.assertEqual(changed["leases"]["runtimes"]["expired"], 1)
        self.assertEqual(changed["cohorts"]["recovery"]["other"], 1)
        query("ALTER TABLE deployments ENABLE ROW LEVEL SECURITY;")
        with self.assertRaises(subprocess.CalledProcessError):
            report()


if __name__ == "__main__":
    unittest.main()
