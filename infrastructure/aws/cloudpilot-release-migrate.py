#!/usr/bin/env python3
"""Run the pinned release's Prisma migrations on the approved local primary."""
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import signal
import stat
import subprocess
import sys
from urllib.parse import quote

PENDING = (
    "20261201160000_maintenance_admission",
    "20261201170000_durable_runtime_dispatch",
    "20261201220000_workspace_aws_inventory",
)
HOSTING_MIGRATION = "20261205200000_application_hosting"
BOOT_MIGRATION = "20261219100000_infrastructure_boot_recovery"
ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "HOME": "/nonexistent",
       "CI": "1", "PRISMA_HIDE_UPDATE_MESSAGE": "1", "CHECKPOINT_DISABLE": "1",
       "DOTENV_CONFIG_QUIET": "true"}
FIELDS = {"port", "database", "user", "password", "system_identifier", "database_oid", "os_user"}
IDENTITY = """
SELECT CASE WHEN pg_is_in_recovery() THEN 'replica' ELSE 'primary' END,
       current_database(), session_user, current_user,
       (SELECT oid FROM pg_database WHERE datname = current_database()),
       (SELECT system_identifier FROM pg_control_system());
"""
LEDGER = """
SELECT attempt.migration_name, attempt.checksum,
       CASE
         WHEN attempt.finished_at >= attempt.started_at AND attempt.rolled_back_at IS NULL THEN 'finished'
         WHEN attempt.finished_at IS NULL AND attempt.rolled_back_at >= attempt.started_at AND EXISTS (
           SELECT 1 FROM public._prisma_migrations AS successor
           WHERE successor.migration_name = attempt.migration_name
             AND successor.started_at >= attempt.rolled_back_at
             AND successor.finished_at >= successor.started_at AND successor.rolled_back_at IS NULL
         ) THEN 'rolled-back'
         ELSE 'invalid'
       END
FROM public._prisma_migrations AS attempt ORDER BY attempt.migration_name, attempt.started_at;
"""
SETTLED = """
SELECT CASE WHEN NOT open AND singleton THEN 'closed' ELSE 'unsafe' END,
       epoch FROM public.maintenance_admission;
SELECT count(*) FROM public.runtime_lifecycle_intents WHERE state IN ('PENDING','ISSUING','REVIEW');
SELECT count(*) FROM public.runtime_dispatch_outbox WHERE "nextAttemptAt" IS NOT NULL;
SELECT count(*) FROM public.deployment_recovery_attempts WHERE status IN ('REQUESTED','RUNNING');
"""
HOSTING_BASELINE = """
SELECT to_regclass('public.application_routes') IS NULL
   AND to_regtype('public."ApplicationRouteKind"') IS NULL
   AND to_regtype('public."ApplicationRouteStatus"') IS NULL
   AND NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.github_installations')
       AND NOT attisdropped AND attname IN ('githubAppId', 'lastVerifiedAt'));
SELECT COALESCE((SELECT relkind = 'r' AND pg_has_role(current_user, relowner, 'USAGE')
   FROM pg_class WHERE oid = to_regclass('public.github_installations')), false);
SELECT NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
   AND has_schema_privilege('public', 'USAGE') AND has_schema_privilege('public', 'CREATE')
   AND has_table_privilege('public._prisma_migrations', 'SELECT')
   AND has_table_privilege('public._prisma_migrations', 'INSERT')
   AND has_table_privilege('public._prisma_migrations', 'UPDATE')
   AND COALESCE(has_table_privilege(to_regclass('public.deployment_runtime_instances'), 'REFERENCES'), false);
"""
HOSTING_SCHEMA = """
WITH relations AS (
  SELECT to_regclass('public.application_routes') AS route, to_regclass('public.github_installations') AS github
), columns AS (
  SELECT a.attrelid, a.attnum, a.attname,
         jsonb_build_array(a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
            pg_get_expr(d.adbin, d.adrelid), a.attidentity::text, a.attgenerated::text) AS definition
  FROM pg_attribute a
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  CROSS JOIN relations r
  WHERE a.attnum > 0 AND NOT a.attisdropped AND (a.attrelid = r.route OR
        (a.attrelid = r.github AND a.attname IN ('githubAppId', 'lastVerifiedAt')))
)
SELECT jsonb_build_object(
  'table', (SELECT jsonb_build_array(relkind, relpersistence, relrowsecurity, relforcerowsecurity, relispartition)
            FROM pg_class WHERE oid = r.route),
  'columns', (SELECT jsonb_agg(definition ORDER BY attnum) FROM columns WHERE attrelid = r.route),
  'github', (SELECT jsonb_agg(definition ORDER BY attname) FROM columns WHERE attrelid = r.github),
  'enums', (SELECT jsonb_object_agg(name, labels) FROM (
    SELECT t.typname AS name, jsonb_agg(e.enumlabel ORDER BY e.enumsortorder) AS labels
    FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname IN ('ApplicationRouteKind', 'ApplicationRouteStatus')
    GROUP BY t.typname) AS kinds),
  'constraints', (SELECT jsonb_agg(jsonb_build_array(conname, pg_get_constraintdef(oid, false), convalidated)
                                   ORDER BY conname) FROM pg_constraint WHERE conrelid = r.route),
  'indexes', (SELECT jsonb_agg(jsonb_build_array(c.relname, pg_get_indexdef(i.indexrelid), i.indisvalid, i.indisready)
                               ORDER BY c.relname) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
               WHERE i.indrelid = r.route),
  'rules', (SELECT count(*) FROM pg_rewrite WHERE ev_class = r.route),
  'containment', jsonb_build_object(
    'fence', to_regclass('public.submission_fence') IS NOT NULL,
    'fenceOwner', (SELECT pg_get_userbyid(c.relowner) FROM pg_class c
                   WHERE c.oid = to_regclass('public.submission_fence') AND c.relkind = 'r'),
    'triggers', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'name', t.tgname, 'enabled', t.tgenabled, 'type', t.tgtype,
        'definition', pg_get_triggerdef(t.oid, true)) ORDER BY t.tgname), '[]'::jsonb)
      FROM pg_trigger t WHERE t.tgrelid = r.route AND NOT t.tgisinternal),
    'guard', (SELECT jsonb_build_object(
        'owner', pg_get_userbyid(p.proowner),
        'securityDefiner', p.prosecdef,
        'config', p.proconfig,
        'source', p.prosrc,
        'publicExecute', EXISTS (
          SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS a
          WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'),
        'roleExecute', (SELECT count(*) FROM (VALUES
            (to_regrole('@api_role@')), (to_regrole('@worker_role@'))) AS approved(role)
          WHERE approved.role IS NOT NULL
            AND has_function_privilege(approved.role, p.oid, 'EXECUTE')))
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'cloudpilot_guard_submission' AND p.pronargs = 0)
  )
)
FROM relations r;
"""

# Canonical deparsed definitions emitted by pg_get_triggerdef under
# search_path = pg_catalog. Any drift in name, event, timing, row-level
# execution, enabled mode, function identity, arguments or WHEN predicate
# changes the definition and is rejected.
APPROVED_ROUTE_TRIGGERS = [
    {"name": "cloudpilot_route_guard", "enabled": "A", "type": 19,
     "definition": "CREATE TRIGGER cloudpilot_route_guard BEFORE UPDATE ON public.application_routes "
                   "FOR EACH ROW WHEN ((new.status = ANY (ARRAY['PENDING'::public.\"ApplicationRouteStatus\", "
                   "'ACTIVE'::public.\"ApplicationRouteStatus\"])) AND (new.status IS DISTINCT FROM old.status OR "
                   "new.\"runtimeInstanceId\" IS DISTINCT FROM old.\"runtimeInstanceId\" OR new.kind = "
                   "'STABLE'::public.\"ApplicationRouteKind\" AND new.revision IS DISTINCT FROM old.revision) OR "
                   "new.promote AND NOT old.promote) EXECUTE FUNCTION public.cloudpilot_guard_submission('new')"},
    {"name": "cloudpilot_submission_guard", "enabled": "A", "type": 7,
     "definition": "CREATE TRIGGER cloudpilot_submission_guard BEFORE INSERT ON public.application_routes "
                   "FOR EACH ROW EXECUTE FUNCTION public.cloudpilot_guard_submission('new')"},
]
SCHEMA_FIELDS = ("table", "columns", "github", "enums", "constraints", "indexes", "rules")
CONTAINMENT_FIELDS = {"fence", "fenceOwner", "triggers", "guard"}
GUARD_FIELDS = {"owner", "securityDefiner", "config", "source", "publicExecute", "roleExecute"}

# Exact body installed by submission-database-fence.sql. Verified against
# pg_proc.prosrc so a replaced or edited guard function is rejected.
APPROVED_GUARD_SOURCE = """
DECLARE
  accepting boolean;
  frozen boolean;
BEGIN
  -- Share the operator's transaction lock. Row locks additionally reject
  -- stale REPEATABLE READ and SERIALIZABLE snapshots after a transition.
  IF NOT pg_try_advisory_xact_lock_shared(51383, 3) THEN
    RAISE EXCEPTION 'workload admission is transitioning' USING ERRCODE = '55000';
  END IF;
  SELECT open INTO STRICT accepting FROM public.maintenance_admission WHERE singleton FOR SHARE;
  SELECT sealed INTO STRICT frozen FROM public.submission_fence WHERE singleton FOR SHARE;
  IF (TG_ARGV[0] = 'new' AND NOT accepting) OR frozen THEN
    RAISE EXCEPTION 'workload admission is closed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
"""


def hosting_schema(target):
    return (HOSTING_SCHEMA
            .replace("@api_role@", target["api_db_role"])
            .replace("@worker_role@", target["worker_db_role"]))


def verify_containment(containment, target):
    require(isinstance(containment, dict) and set(containment) == CONTAINMENT_FIELDS,
            "hosting-containment-mismatch")
    if containment["fence"] is not True:
        require(containment["fence"] is False and containment["fenceOwner"] is None
                and containment["triggers"] == [] and containment["guard"] is None,
                "hosting-containment-mismatch")
        return
    require(isinstance(containment["triggers"], list)
            and containment["triggers"] == APPROVED_ROUTE_TRIGGERS,
            "hosting-containment-mismatch")
    owner = containment["fenceOwner"]
    guard = containment["guard"]
    require(isinstance(owner, str) and owner not in {target["api_db_role"], target["worker_db_role"]}
            and isinstance(guard, dict) and set(guard) == GUARD_FIELDS
            and guard["owner"] == owner and guard["securityDefiner"] is True
            and guard["config"] == ["search_path=pg_catalog"]
            and guard["source"] == APPROVED_GUARD_SOURCE
            and guard["publicExecute"] is False and guard["roleExecute"] == 0,
            "hosting-containment-mismatch")


def verify_hosting_schema(raw, target, schema_path):
    schema = json.loads(raw)
    require(isinstance(schema, dict) and set(schema) == {*SCHEMA_FIELDS, "containment"},
            "hosting-schema-mismatch")
    expected = json.loads(schema_path.read_bytes())
    require({field: schema[field] for field in SCHEMA_FIELDS} == expected,
            "hosting-schema-mismatch")
    verify_containment(schema["containment"], target)


class Refusal(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Refusal(reason)


def unique_object(pairs):
    value = dict(pairs)
    require(len(value) == len(pairs), "duplicate-config-key")
    return value


def config(path, phase6=False):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
        info = os.fstat(file.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o600
                and info.st_nlink == 1, "unsafe-migration-config")
        raw = file.read(8193)
    require(len(raw) <= 8192, "oversized-migration-config")
    value = json.loads(raw, object_pairs_hook=unique_object)
    roles = {"api_db_role", "worker_db_role"} if phase6 else set()
    fields = FIELDS | ({"admission_epoch"} | roles if phase6 else set())
    require(isinstance(value, dict) and set(value) == fields, "invalid-migration-config")
    if phase6:
        require(type(value["admission_epoch"]) is int and 0 <= value["admission_epoch"] <= 2**63 - 1,
                "invalid-admission-epoch")
    require(type(value["port"]) is int and 1 <= value["port"] <= 65535, "invalid-migration-port")
    for field in ("database", "user", "os_user", *roles):
        require(isinstance(value[field], str) and re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_-]{0,62}", value[field]),
                "invalid-migration-identity")
    for field in ("system_identifier", "database_oid"):
        require(type(value[field]) is int and value[field] > 0, "invalid-database-pin")
    require(isinstance(value["password"], str) and 1 <= len(value["password"]) <= 1024
            and all(ord(c) >= 32 for c in value["password"]), "invalid-migration-credential")
    actor = pwd.getpwnam(value["os_user"])
    require(actor.pw_uid != 0 and actor.pw_gid != 0
            and actor.pw_name not in {"ubuntu", "cloudpilot-api", "cloudpilot-web", "cloudpilot-worker"},
            "unsafe-migration-executor")
    return value, actor


def psql(target, sql):
    env = dict(ENV, PGHOST="127.0.0.1", PGPORT=str(target["port"]), PGDATABASE=target["database"],
               PGUSER=target["user"], PGPASSWORD=target["password"], PGCONNECT_TIMEOUT="3")
    return subprocess.run(["/usr/bin/psql", "-XwqAt", "-F", "|", "-v", "ON_ERROR_STOP=1"],
                          input=sql, text=True, env=env, capture_output=True, timeout=15, check=True).stdout.splitlines()


def postgres(target, query):
    sql = ("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; "
           "SET LOCAL statement_timeout = '5s'; SET LOCAL lock_timeout = '2s'; "
           "SET LOCAL row_security = off; SET LOCAL search_path = pg_catalog; " + IDENTITY + query + "COMMIT;")
    rows = psql(target, sql)
    identity = ("primary", target["database"], target["user"], target["user"],
                str(target["database_oid"]), str(target["system_identifier"]))
    require(rows and rows[0] == "|".join(identity), "database-identity-mismatch")
    return rows[1:]


def expected_ledger(root, phase6=False):
    migrations = root / "packages/database/prisma/migrations"
    names = sorted(path.name for path in migrations.iterdir() if path.is_dir())
    require(all(re.fullmatch(r"\d{14}_[a-z0-9_]+", name) for name in names),
            "migration-layout-mismatch")
    if phase6:
        # Phase 6 upgrades may append migrations after the hosting boundary.
        # The admission trio and hosting migration must remain contiguous.
        tail = PENDING + (HOSTING_MIGRATION,)
        anchors = [index for index in range(len(names) - len(tail) + 1)
                   if tuple(names[index:index + len(tail)]) == tail]
        require(len(anchors) == 1, "migration-layout-mismatch")
    else:
        require(len(names) == 22 and tuple(names[-len(PENDING):]) == PENDING,
                "migration-layout-mismatch")
    return [f"{name}|{hashlib.sha256((migrations / name / 'migration.sql').read_bytes()).hexdigest()}|finished"
            for name in names]


def ledger_finished(rows, expected, reason):
    accepted = {tuple(row.split("|")[:2]) for row in expected}
    finished = set()
    reconciled = set()
    for row in rows:
        parts = row.split("|")
        require(len(parts) == 3 and tuple(parts[:2]) in accepted, reason)
        require(parts[2] in {"finished", "rolled-back"}, reason)
        if parts[2] == "finished":
            require(parts[0] not in finished, reason)
            finished.add(parts[0])
        else:
            reconciled.add(parts[0])
    require(reconciled <= finished, reason)
    return finished


def check_ledger(rows, expected, reason):
    finished = set()
    accepted = {tuple(row.split("|")[:2]) for row in expected}
    for row in rows:
        parts = row.split("|")
        require(len(parts) == 3 and tuple(parts[:2]) in accepted, reason)
        name, _, state = parts
        require(state in {"finished", "rolled-back"}, reason)
        if state == "finished":
            require(name not in finished, reason)
            finished.add(name)
    require(len(finished) == len(accepted), reason)


def deploy(root, target, actor):
    user = quote(target["user"], safe="")
    password = quote(target["password"], safe="")
    url = f"postgresql://{user}:{password}@127.0.0.1:{target['port']}/{target['database']}?schema=public"
    # The Prisma process inherits only the approved connection and runs without root groups.
    command = ["/usr/bin/node", str(root / "node_modules/prisma/build/index.js"), "migrate", "deploy"]
    with subprocess.Popen(command, cwd=root / "packages/database", env=dict(ENV, DATABASE_URL=url),
                          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                          user=actor.pw_uid, group=actor.pw_gid, extra_groups=[], start_new_session=True) as process:
        try:
            require(process.wait(timeout=180) == 0, "prisma-deploy-failed")
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            raise Refusal("prisma-deploy-timeout") from None


def grant_hosting_access(target):
    roles = ", ".join(f'"{name}"' for name in sorted({target["api_db_role"], target["worker_db_role"]}))
    psql(target, f"""
BEGIN;
SET LOCAL statement_timeout = '5s';
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog;
SELECT NOT pg_is_in_recovery() AND current_database() = '{target["database"]}'
   AND session_user = '{target["user"]}' AND current_user = '{target["user"]}'
   AND (SELECT oid::text FROM pg_database WHERE datname = current_database()) = '{target["database_oid"]}'
   AND (SELECT system_identifier::text FROM pg_control_system()) = '{target["system_identifier"]}' AS approved_primary
\\gset
\\if :approved_primary
GRANT SELECT, INSERT, UPDATE ON public.application_routes TO {roles};
-- Hosting route discovery locks project rows with
-- SELECT ... FOR UPDATE, which requires an UPDATE privilege.
-- The column-level grant on the primary key is the minimal
-- privilege that satisfies the lock without permitting the
-- worker to mutate project columns (see
-- submission-database-roles.sql). Rehearsal and probe
-- databases may legitimately predate the projects table, so
-- the grant is applied only when the relation exists; the
-- phase-6 grant verification probe still fails closed if a
-- production database is missing the privilege.
DO $$
DECLARE
  role_name text;
BEGIN
  IF to_regclass('public.projects') IS NOT NULL THEN
    FOREACH role_name IN ARRAY ARRAY['{target["api_db_role"]}', '{target["worker_db_role"]}'] LOOP
      -- An existing effective privilege needs no grant option on the executor.
      IF NOT has_column_privilege(role_name, 'public.projects', 'id', 'UPDATE') THEN
        EXECUTE format('GRANT UPDATE (id) ON public.projects TO %I', role_name);
        IF NOT has_column_privilege(role_name, 'public.projects', 'id', 'UPDATE') THEN
          RAISE EXCEPTION 'Missing required project lock privilege';
        END IF;
      END IF;
    END LOOP;
  END IF;
END $$;
-- API recovery/readiness probes read the migration ledger;
-- both runtime roles require SELECT on it. The relation is
-- created by the migration runner, so the grant is applied
-- only when it already exists.
DO $$
BEGIN
  IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT ON public._prisma_migrations TO {roles}';
  END IF;
END $$;
-- New boot recovery reservations use the existing guarded tables. Grant
-- the configured worker role insertion only when the boot migration exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.runtime_lifecycle_intents')
      AND attname = 'bootRecoveryGeneration' AND NOT attisdropped) THEN
    EXECUTE 'GRANT INSERT ON public.runtime_lifecycle_intents, public.runtime_dispatch_outbox TO "{target["worker_db_role"]}"';
  END IF;
END $$;
\\else
DO $$ BEGIN RAISE EXCEPTION 'Unapproved database identity'; END $$;
\\endif
COMMIT;
""")


def run(action, root, config_path, phase6=False):
    target, actor = config(config_path, phase6)
    expected = expected_ledger(root, phase6)
    if action in ("baseline", "deploy"):
        rows = postgres(target, LEDGER + (SETTLED + HOSTING_BASELINE if phase6 else ""))
        if phase6:
            ledger = rows[:-7]
            finished = ledger_finished(ledger, expected, "baseline-ledger-mismatch")
            names = [row.split("|")[0] for row in expected]

            # Verify already-applied Phase 6 migrations without replay.
            if finished == set(names):
                run("closed", root, config_path, phase6=True)
                return

            # Upgrades may carry migrations appended after the hosting
            # boundary; only those and an unapplied hosting migration are
            # pending. Everything before them must already be finished.
            # An upgrade from any previously signed append-only prefix is
            # valid. Earlier gaps, unknown checksums and incomplete attempts
            # still fail closed.
            require(len(finished) >= names.index(HOSTING_MIGRATION) and
                    finished == set(names[:len(finished)]), "baseline-ledger-mismatch")
            require(rows[-7:-3] == [f"closed|{target['admission_epoch']}", "0", "0", "0"],
                    "baseline-state-mismatch")
            # The pre-hosting probe reports 't' only while the hosting boundary
            # is unapplied; once it is finished the route objects must exist.
            require(rows[-3] == ("f" if HOSTING_MIGRATION in finished else "t"),
                    "baseline-state-mismatch")
            require(rows[-2] == "t", "migration-executor-does-not-own-github-installations")
            require(rows[-1] == "t", "migration-executor-missing-ddl-privileges")
        else:
            check_ledger(rows, expected[:19], "baseline-ledger-mismatch")
        if action == "deploy":
            deploy(root, target, actor)
            if phase6:
                grant_hosting_access(target)
        return
    grants = ""
    if phase6:
        boot_grant = ""
        if any(row.startswith(BOOT_MIGRATION + "|") for row in expected):
            boot_grant = f"""
 AND (role <> '{target["worker_db_role"]}' OR (
   has_table_privilege(role, 'public.runtime_lifecycle_intents', 'INSERT')
   AND has_table_privilege(role, 'public.runtime_dispatch_outbox', 'INSERT')
   AND has_column_privilege(role, 'public.runtime_lifecycle_intents', 'bootRecoveryGeneration', 'SELECT')
   AND has_column_privilege(role, 'public.deployment_runtime_instances', 'desiredState', 'SELECT')))
"""
        grants = f"""
SELECT CASE WHEN to_regclass('public.application_routes') IS NULL THEN 0 ELSE (
 SELECT count(*) FROM (VALUES ('{target["api_db_role"]}'), ('{target["worker_db_role"]}')) AS approved(role)
 WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role)
 AND has_schema_privilege(role, 'public', 'USAGE')
 AND has_table_privilege(role, 'public.application_routes', 'SELECT')
 AND has_table_privilege(role, 'public.application_routes', 'INSERT')
 AND has_table_privilege(role, 'public.application_routes', 'UPDATE')
 -- API recovery/readiness probes read the migration ledger;
 -- both runtime roles require SELECT on it. The grant issued
 -- by grant_hosting_access and submission-database-roles.sql
 -- is SELECT-only; rehearsal fixtures may legitimately hold
 -- broader DML through default privileges, so modification
 -- rights are verified out-of-band rather than probed here.
 AND has_table_privilege(role, 'public._prisma_migrations', 'SELECT')
 -- Hosting settlement locks project rows via SELECT ... FOR UPDATE,
 -- which requires an UPDATE privilege; the worker role carries a
 -- column-level grant on the primary key (see
 -- submission-database-roles.sql). Approved rehearsal/probe
 -- databases may legitimately predate the projects relation;
 -- the privilege is only required where the table exists, so a
 -- production database missing the grant still fails closed.
 AND CASE WHEN to_regclass('public.projects') IS NULL THEN true
          ELSE has_column_privilege(role, 'public.projects', 'id', 'UPDATE')
     END {boot_grant}) END;
"""
    rows = postgres(target, LEDGER + SETTLED + (hosting_schema(target) if phase6 else "") + grants)
    suffix = 6 if phase6 else 4
    check_ledger(rows[:-suffix], expected, "target-ledger-mismatch")
    count = len(rows) - suffix
    admission = re.fullmatch(r"closed\|([0-9]+)", rows[count])
    epoch = target["admission_epoch"] if phase6 else 0
    require(admission and int(admission[1]) >= epoch
            and (action == "settled" or int(admission[1]) == epoch), "admission-not-closed")
    require(rows[count + 1:count + 4] == ["0", "0", "0"], "unsettled-dispatch-or-recovery")
    if phase6:
        schema_path = Path(__file__).with_name("cloudpilot-release-hosting-schema.json")
        verify_hosting_schema(rows[count + 4], target, schema_path)
        require(rows[count + 5] == "2", "hosting-grants-mismatch")


if __name__ == "__main__":
    try:
        require(os.geteuid() == 0 and (len(sys.argv) == 4 or sys.argv[4:] == ["--phase6"])
                and sys.argv[1] in {"baseline", "deploy", "closed", "settled"}, "invalid-invocation")
        run(sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3]), len(sys.argv) == 5)
        print("Migration phase verified.")
    except Refusal as cause:
        print(f"NO-GO [{cause}]", file=sys.stderr)
        sys.exit(1)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        print("NO-GO [migration-command-or-database-failed]", file=sys.stderr)
        sys.exit(1)
