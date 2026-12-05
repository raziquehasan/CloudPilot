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
SELECT migration_name, checksum,
       CASE WHEN finished_at IS NOT NULL AND rolled_back_at IS NULL THEN 'finished' ELSE 'invalid' END
FROM public._prisma_migrations ORDER BY migration_name;
"""
SETTLED = """
SELECT CASE WHEN NOT open AND singleton THEN 'closed' ELSE 'unsafe' END,
       epoch FROM public.maintenance_admission;
SELECT count(*) FROM public.runtime_lifecycle_intents WHERE state IN ('PENDING','ISSUING','REVIEW');
SELECT count(*) FROM public.runtime_dispatch_outbox WHERE "nextAttemptAt" IS NOT NULL;
SELECT count(*) FROM public.deployment_recovery_attempts WHERE status IN ('REQUESTED','RUNNING');
"""
HOSTING_SCHEMA = """
SELECT count(*) FROM information_schema.columns
 WHERE table_schema = 'public' AND (
   (table_name = 'application_routes' AND column_name IN ('runtimeGeneration', 'revision', 'verificationKey',
                                                         'upstreamEndpointId', 'verifiedAt')) OR
   (table_name = 'github_installations' AND column_name IN ('githubAppId', 'lastVerifiedAt')));
SELECT count(*) FROM pg_constraint WHERE conrelid = to_regclass('public.application_routes')
 AND convalidated AND conname IN ('app_route_runtime_fkey', 'app_route_active_target');
SELECT count(*) FROM pg_index WHERE indrelid = to_regclass('public.application_routes') AND indisvalid AND indisunique
 AND indexrelid IN (to_regclass('public.app_route_one_stable'), to_regclass('public.app_route_one_preview'));
"""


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
    tail = PENDING + ((HOSTING_MIGRATION,) if phase6 else ())
    require(len(names) == (23 if phase6 else 22) and tuple(names[-len(tail):]) == tail
            and all(re.fullmatch(r"\d{14}_[a-z0-9_]+", name) for name in names), "migration-layout-mismatch")
    return [f"{name}|{hashlib.sha256((migrations / name / 'migration.sql').read_bytes()).hexdigest()}|finished"
            for name in names]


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
\\else
DO $$ BEGIN RAISE EXCEPTION 'Unapproved database identity'; END $$;
\\endif
COMMIT;
""")


def run(action, root, config_path, phase6=False):
    target, actor = config(config_path, phase6)
    expected = expected_ledger(root, phase6)
    if action in ("baseline", "deploy"):
        baseline = expected[:-1] if phase6 else expected[:19]
        rows = postgres(target, LEDGER + (SETTLED + HOSTING_SCHEMA if phase6 else ""))
        baseline_suffix = [f"closed|{target['admission_epoch']}", "0", "0", "0", "0", "0", "0"] if phase6 else []
        require((rows[:len(baseline)] if phase6 else rows) == baseline, "baseline-ledger-mismatch")
        require(rows[len(baseline):] == baseline_suffix, "baseline-state-mismatch")
        if action == "deploy":
            deploy(root, target, actor)
            if phase6:
                grant_hosting_access(target)
        return
    grants = ""
    if phase6:
        grants = f"""
SELECT CASE WHEN to_regclass('public.application_routes') IS NULL THEN 0 ELSE (
 SELECT count(*) FROM (VALUES ('{target["api_db_role"]}'), ('{target["worker_db_role"]}')) AS approved(role)
 WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role)
 AND has_table_privilege(role, 'public.application_routes', 'SELECT')
 AND has_table_privilege(role, 'public.application_routes', 'INSERT')
 AND has_table_privilege(role, 'public.application_routes', 'UPDATE')) END;
"""
    rows = postgres(target, LEDGER + SETTLED + (HOSTING_SCHEMA if phase6 else "") + grants)
    count = len(expected)
    require(rows[:count] == expected and len(rows) == count + (8 if phase6 else 4), "target-ledger-mismatch")
    admission = re.fullmatch(r"closed\|([0-9]+)", rows[count])
    epoch = target["admission_epoch"] if phase6 else 0
    require(admission and int(admission[1]) >= epoch
            and (action != "closed" or int(admission[1]) == epoch), "admission-not-closed")
    require(rows[count + 1:count + 4] == ["0", "0", "0"], "unsettled-dispatch-or-recovery")
    if phase6:
        require(rows[count + 4:count + 7] == ["7", "2", "2"], "hosting-schema-mismatch")
        require(rows[count + 7] == "2", "hosting-grants-mismatch")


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
