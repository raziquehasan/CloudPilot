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


class Refusal(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Refusal(reason)


def unique_object(pairs):
    value = dict(pairs)
    require(len(value) == len(pairs), "duplicate-config-key")
    return value


def config(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
        info = os.fstat(file.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o600
                and info.st_nlink == 1, "unsafe-migration-config")
        raw = file.read(8193)
    require(len(raw) <= 8192, "oversized-migration-config")
    value = json.loads(raw, object_pairs_hook=unique_object)
    require(isinstance(value, dict) and set(value) == FIELDS, "invalid-migration-config")
    require(type(value["port"]) is int and 1 <= value["port"] <= 65535, "invalid-migration-port")
    for field in ("database", "user", "os_user"):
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


def postgres(target, query):
    sql = ("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; "
           "SET LOCAL statement_timeout = '5s'; SET LOCAL lock_timeout = '2s'; "
           "SET LOCAL row_security = off; SET LOCAL search_path = pg_catalog; " + IDENTITY + query + "COMMIT;")
    env = dict(ENV, PGHOST="127.0.0.1", PGPORT=str(target["port"]), PGDATABASE=target["database"],
               PGUSER=target["user"], PGPASSWORD=target["password"], PGCONNECT_TIMEOUT="3")
    result = subprocess.run(["/usr/bin/psql", "-XwqAt", "-F", "|", "-v", "ON_ERROR_STOP=1"],
                            input=sql, text=True, env=env, capture_output=True, timeout=15, check=True)
    rows = result.stdout.splitlines()
    identity = ("primary", target["database"], target["user"], target["user"],
                str(target["database_oid"]), str(target["system_identifier"]))
    require(rows and rows[0] == "|".join(identity), "database-identity-mismatch")
    return rows[1:]


def expected_ledger(root):
    migrations = root / "packages/database/prisma/migrations"
    names = sorted(path.name for path in migrations.iterdir() if path.is_dir())
    require(len(names) == 22 and tuple(names[-3:]) == PENDING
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


def run(action, root, config_path):
    target, actor = config(config_path)
    expected = expected_ledger(root)
    if action in ("baseline", "deploy"):
        require(postgres(target, LEDGER) == expected[:19], "baseline-ledger-mismatch")
        if action == "deploy":
            deploy(root, target, actor)
        return
    rows = postgres(target, LEDGER + SETTLED)
    require(rows[:22] == expected and len(rows) == 26, "target-ledger-mismatch")
    require(re.fullmatch(r"closed\|[0-9]+", rows[22])
            and (action != "closed" or rows[22] == "closed|0"), "admission-not-closed")
    require(rows[23:] == ["0", "0", "0"], "unsettled-dispatch-or-recovery")


if __name__ == "__main__":
    try:
        require(os.geteuid() == 0 and len(sys.argv) == 4
                and sys.argv[1] in {"baseline", "deploy", "closed", "settled"}, "invalid-invocation")
        run(sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3]))
        print("Migration phase verified.")
    except Refusal as cause:
        print(f"NO-GO [{cause}]", file=sys.stderr)
        sys.exit(1)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        print("NO-GO [migration-command-or-database-failed]", file=sys.stderr)
        sys.exit(1)
