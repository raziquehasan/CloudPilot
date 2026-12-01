#!/usr/bin/env python3
"""Strict diagnostic runner. It never publishes a deployment gate."""
import argparse
import configparser
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets

spec = importlib.util.spec_from_file_location(
    "release_evidence", Path(__file__).with_name("cloudpilot-release-evidence.py"))
observer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(observer)
SQL_SHA256 = "47198798e2099f830d9f02eeb189c2a5c39557b258d181d4ca901ba4232a5219"
TABLES = (
    "projects", "deployments", "deployment_builds", "deployment_runtime_instances",
    "deployment_source_preparations", "deployment_outbox_events", "deployment_log_notification_outbox",
    "deployment_log_sequences", "deployment_recovery_attempts", "deployment_health_states",
    "deployment_health_checks",
)


def privilege_check(user):
    allowed = ", ".join(f"'{table}'" for table in TABLES)
    return f"""
SELECT current_user = '{user}'
   AND NOT pg_is_in_recovery()
   AND current_setting('transaction_read_only') = 'on'
   AND current_setting('transaction_isolation') = 'repeatable read'
   AND EXISTS (
       SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolcanlogin
       AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
       AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid))
   AND NOT has_database_privilege(current_database(), 'CREATE,TEMP')
   AND NOT EXISTS (SELECT 1 FROM pg_namespace n WHERE has_schema_privilege(n.oid, 'CREATE'))
   AND NOT EXISTS (
       SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
       AND has_function_privilege(p.oid, 'EXECUTE'))
   AND (
       SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname IN ({allowed}) AND c.relkind IN ('r', 'p')
       AND has_table_privilege(c.oid, 'SELECT')
   ) = {len(TABLES)}
   AND NOT EXISTS (
       SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE left(n.nspname, 3) <> 'pg_' AND n.nspname <> 'information_schema'
       AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(c.oid, 'USAGE,SELECT,UPDATE')
       WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f') THEN
           has_table_privilege(c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           OR has_any_column_privilege(c.oid, 'INSERT,UPDATE,REFERENCES')
           OR (NOT (n.nspname = 'public' AND c.relname IN ({allowed}))
               AND has_any_column_privilege(c.oid, 'SELECT'))
       ELSE false END
   );
"""


def observe(sql_path):
    target = observer.postgres_target()
    raw = sql_path.read_bytes()
    observer.require(hashlib.sha256(raw).hexdigest() == SQL_SHA256, "reconciliation-digest-mismatch")
    original = raw.decode("ascii")
    # Append verification just before commit, within the unchanged report snapshot.
    sql = original.removesuffix("COMMIT;\n") + privilege_check(target["user"]) + "COMMIT;\n"
    output = observer.run(["psql", "-XwqAt", "-v", "ON_ERROR_STOP=1"], sql,
                          observer.postgres_environment(target), deadline=20).splitlines()
    observer.require(len(output) == 2 and output[-1] == "t", "observer-privileges-or-target-unverified")
    report = json.loads(output[0], object_pairs_hook=observer.unique_dict)
    observer.require(report.get("read_only_primary") is True, "not-read-only-primary")
    return report


def save_report(report, directory, name):
    observer.require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.json", name), "invalid-report-name")
    with observer.locked_directory(directory) as fd:
        temporary = f".report-{secrets.token_hex(16)}"
        file = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
        try:
            with os.fdopen(file, "w", encoding="ascii") as stream:
                os.fchmod(stream.fileno(), 0o600)
                json.dump(report, stream, sort_keys=True)
                stream.write("\n")
                stream.flush()
                os.fsync(stream.fileno())
            os.link(temporary, name, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
        finally:
            os.unlink(temporary, dir_fd=fd)
            os.fsync(fd)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("sql", type=Path)
    parser.add_argument("directory", type=Path)
    parser.add_argument("name")
    args = parser.parse_args()
    try:
        observer.require(os.geteuid() == 0, "root-required")
        save_report(observe(args.sql), args.directory, args.name)
    except observer.Refusal as error:
        print(f"NO-GO [{error}]")
        return 1
    except (OSError, ValueError, TypeError, AttributeError, configparser.Error):
        print("NO-GO [observation-unavailable]")
        return 1
    print("PASS [private-diagnostic-saved]")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
