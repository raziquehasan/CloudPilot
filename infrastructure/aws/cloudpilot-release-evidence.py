#!/usr/bin/env python3
"""Read-only CloudPilot release evidence collectors for an approved Linux host."""
import argparse
import base64
import configparser
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import hashlib
import http.client
import ipaddress
import json
import os
from pathlib import Path
import re
import runpy
import select
import shlex
import socket
import stat
import subprocess
import sys
import tempfile
import time
from urllib.parse import parse_qsl, unquote, urlsplit

OLD = "b41e226c7605e6431f2116c01ad250b690537789"
NEW = "0a4afa180bb5a4481548b619606fac031800b4b0"
DIRECTORY = Path("/var/lib/cloudpilot-release-evidence-0a4afa1")
SCOPE = Path("/etc/cloudpilot/release-0a4afa1-observers.json")
PG_SERVICE = Path("/etc/cloudpilot/release-0a4afa1-observer.pg_service.conf")
PG_PASS = Path("/etc/cloudpilot/release-0a4afa1-observer.pgpass")
CONSOLE = False
CONSOLE_INPUTS = Path("/etc/cloudpilot/release-7403edc")
OLD_ROOT = "/home/ubuntu/CloudPilot"
NEW_ROOT = "/home/ubuntu/cloudpilot-releases/7403edc"
PHASE6 = False
SUBMISSION_REDIS_PROFILE = Path("/etc/cloudpilot/submission-redis.json")
REHEARSAL_MARKER = Path("/run")
MODES = ("preflight", "deploy", "recover-migration", "resume", "rollback")
STOPPED_MODES = {"recover-migration", "resume", "rollback"}
DRAIN = ("queue-drain", "database-outbox-drain", "recovery-drain")
SHORT_LIVED = ("submission-barrier", *DRAIN)
GATES = (
    "release-provenance", "effective-flags", "identity-permissions",
    "dependency-health", "metadata-firewall", "submission-barrier", *DRAIN,
)
REFER = r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}"
UID = r"[1-9][0-9]*"
UUID = r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"
DOCKER_ID = r"[a-f0-9]{64}"
IMAGE_ID = "sha256:" + DOCKER_ID
STARTED_AT = r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?Z"
PRIVATE_NETWORKS = tuple(map(ipaddress.ip_network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))
DEPENDENCY_ENV = {"DATABASE_URL", "REDIS_URL", "QUEUE_PREFIX"}
QUEUES = ("deployment", "build", "runtime", "rollback", "diagnostic")
STATES = {
    "active": ("LLEN", "active"), "waiting": ("LLEN", "wait"),
    "paused": ("LLEN", "paused"), "delayed": ("ZCARD", "delayed"),
    "prioritized": ("ZCARD", "prioritized"), "waiting-children": ("ZCARD", "waiting-children"),
}
DB_TABLES = {
    "deployments": ("STOPPED", "executionLeaseToken", "executionLeaseExpiresAt"),
    "deployment_builds": ("SUCCEEDED", "executionLeaseToken", "executionLeaseExpiresAt"),
    "deployment_runtime_instances": ("STOPPED", "executionLeaseToken", "executionLeaseExpiresAt"),
    "deployment_source_preparations": ("READY",),
    "deployment_outbox_events": ("PUBLISHED", "leaseToken", "leaseExpiresAt"),
    "deployment_log_notification_outbox": ("PUBLISHED", "leaseToken", "leaseExpiresAt"),
}
PHASE6_TERMINAL = {
    "deployments": {"RUNNING", "STOPPED", "SUCCEEDED", "FAILED", "CANCELLED", "ROLLED_BACK"},
    "deployment_runtime_instances": {"RUNNING", "STOPPED", "FAILED", "CANCELLED"},
    "deployment_builds": {"SUCCEEDED", "FAILED", "CANCELLED"},
    "deployment_source_preparations": {"READY", "FAILED", "CANCELLED"},
}
RECOVERY_TABLE = "deployment_recovery_attempts"
ENVIRONMENT = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"}


class Refusal(Exception):
    """Messages are fixed stage names and contain no observer output."""


def require(condition, stage):
    if not condition:
        raise Refusal(stage)


def select_console():
    global CONSOLE, NEW, DIRECTORY, SCOPE, PG_SERVICE, PG_PASS
    CONSOLE = True
    NEW = "7403edcf92e6aeb40fd39f9ea3f44d0d64864c8e"
    DIRECTORY = Path("/var/lib/cloudpilot-release-evidence-7403edc")
    SCOPE = Path("/etc/cloudpilot/release-7403edc-observers.json")
    PG_SERVICE = Path("/etc/cloudpilot/release-7403edc-observer.pg_service.conf")
    PG_PASS = Path("/etc/cloudpilot/release-7403edc-observer.pgpass")


def select_phase6(commit):
    global CONSOLE, PHASE6, OLD, NEW, OLD_ROOT, NEW_ROOT, DIRECTORY, SCOPE, PG_SERVICE, PG_PASS, CONSOLE_INPUTS
    profile = runpy.run_path(str(Path(__file__).with_name("cloudpilot-release-phase6.py")))["phase6_profile"]
    tag, CONSOLE_INPUTS, NEW_ROOT, OLD, OLD_ROOT, _, _ = profile(commit)
    CONSOLE, PHASE6, NEW = True, True, commit
    DIRECTORY = Path(f"/var/lib/cloudpilot-release-evidence-{tag}")
    SCOPE = Path(f"/etc/cloudpilot/release-{tag}-observers.json")
    PG_SERVICE = Path(f"/etc/cloudpilot/release-{tag}-observer.pg_service.conf")
    PG_PASS = Path(f"/etc/cloudpilot/release-{tag}-observer.pgpass")


def rehearsal_run_id():
    keys = ("RUNNER_ENVIRONMENT", "GITHUB_ACTIONS", "GITHUB_RUN_ID")
    if not any(os.environ.get(key) for key in keys):
        return None
    run_id = os.environ.get("GITHUB_RUN_ID", "")
    require(os.geteuid() == 0 and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
            and os.environ.get("GITHUB_ACTIONS") == "true"
            and re.fullmatch(r"[0-9]+", run_id), "invalid-rehearsal-context")
    marker = REHEARSAL_MARKER / f"cloudpilot-release-rehearsal-{run_id}"
    expected = f"{run_id} {Path('/proc/sys/kernel/random/boot_id').read_text().strip()}\n"
    try:
        fd = os.open(marker, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        raise Refusal("invalid-rehearsal-context") from None
    with os.fdopen(fd, encoding="ascii") as file:
        verify_private_file(os.fstat(file.fileno()))
        require(file.read(256) == expected, "invalid-rehearsal-context")
    return run_id


def evidence_directory():
    run_id = rehearsal_run_id()
    return Path(f"/var/lib/cloudpilot-release-rehearsal-evidence-{run_id}") if run_id else DIRECTORY


def scope_path():
    run_id = rehearsal_run_id()
    return Path(f"/etc/cloudpilot/release-rehearsal-{run_id}-observers.json") if run_id else SCOPE


def pg_service_path():
    run_id = rehearsal_run_id()
    return (Path(f"/etc/cloudpilot/release-rehearsal-{run_id}-observer.pg_service.conf")
            if run_id else PG_SERVICE)


def pg_pass_path():
    run_id = rehearsal_run_id()
    return Path(f"/etc/cloudpilot/release-rehearsal-{run_id}-observer.pgpass") if run_id else PG_PASS


def unique_dict(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), "duplicate-json-key")
    return result


def secure_json(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
        verify_private_file(os.fstat(file.fileno()))
        raw = file.read(65537)
    require(len(raw) <= 65536, "oversized-input")
    value = json.loads(raw, object_pairs_hook=unique_dict)
    require(isinstance(value, dict), "invalid-json-object")
    return value


def verify_private_file(info):
    require(stat.S_ISREG(info.st_mode) and info.st_uid == 0
            and stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1, "unsafe-private-file")


def run(args, input_text=None, extra_env=None, *, deadline=8):
    try:
        result = subprocess.run(
            args, input=input_text, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env={**ENVIRONMENT, **(extra_env or {})}, text=True, timeout=deadline, check=True,
        )
    except subprocess.TimeoutExpired:
        raise Refusal("observer-timeout") from None
    except (OSError, subprocess.CalledProcessError):
        raise Refusal("observer-command-failed") from None
    require(len(result.stdout) <= 1_048_576, "oversized-observation")
    return result.stdout.rstrip("\n")


def unit_property(unit, name):
    return run(["systemctl", "--no-pager", "show", "--value", "-p", name, unit])


def scope_identity():
    identity = {"boot_id": Path("/proc/sys/kernel/random/boot_id").read_text().strip()}
    require(re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", identity["boot_id"]),
            "invalid-boot-id")
    for key, unit in (("docker_invocation", "docker.service"),
                      ("firewall_invocation", "cloudpilot-metadata-early.service")):
        require(unit_property(unit, "ActiveState") == "active", "dependency-unit-inactive")
        value = unit_property(unit, "InvocationID")
        require(re.fullmatch(r"[0-9a-f]{32}", value) and int(value, 16), "invalid-invocation")
        identity[key] = value
    return identity


def evidence(gate, mode, identity, reference, observed_at, binding=None):
    record = dict(gate=gate, mode=mode, old_sha=OLD, new_sha=NEW, **identity,
                  observed_at=observed_at, verdict="pass", source="observer", reference=reference)
    if PHASE6:
        require(isinstance(binding, str) and re.fullmatch(r"[a-f0-9]{64}", binding), "invalid-dependency-binding")
        record["dependency_binding"] = binding
    return record


def validate_record(record, gate, mode, identity, now, binding=None):
    reference = record.get("reference")
    require(isinstance(reference, str) and re.fullmatch(REFER, reference), "invalid-reference")
    timestamp = record.get("observed_at")
    require(type(timestamp) is int and 0 <= timestamp <= 2**63 - 1, "invalid-evidence-timestamp")
    age = now - timestamp
    maximum = 120 if gate in SHORT_LIVED else 900
    require(0 <= age <= maximum, f"stale-evidence {gate} age={age:.3f}s maximum={maximum}s")
    expected = evidence(gate, mode, identity, reference, timestamp, binding)
    if gate in ("release-provenance", "identity-permissions", "submission-barrier"):
        if record.get("source") == "operator-attestation":
            expected["source"] = "operator-attestation"
    require(record == expected, "conflicting-evidence")


@contextmanager
def locked_directory(path):
    import fcntl

    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        require(info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o700, "unsafe-evidence-directory")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refusal("collector-lock-busy") from None
        yield fd
    finally:
        os.close(fd)


def publish(path, record, identity, binding=None):
    gate, mode = record["gate"], record["mode"]
    now = time.time()
    validate_record(record, gate, mode, identity, now, binding)
    with locked_directory(path) as fd:
        target = f"{gate}.json"
        pinned_path = Path(f"/proc/self/fd/{fd}")
        try:
            previous = secure_json(pinned_path / target)
        except FileNotFoundError:
            previous = None
        if previous is not None:
            # Refuse conflicting scope even after it expires. Operators retain
            # the previous session's evidence before explicitly switching scope.
            validate_record(previous, gate, mode, identity, previous.get("observed_at")
                            if type(previous.get("observed_at")) is int else now, binding)
            require(previous["reference"] == record["reference"]
                    and previous["observed_at"] <= record["observed_at"], "conflicting-evidence")
        name = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="ascii", dir=pinned_path,
                                             prefix=".pending-", delete=False) as file:
                name = Path(file.name).name
                json.dump(record, file, sort_keys=True)
                file.write("\n")
                file.flush()
                os.fsync(file.fileno())
            os.replace(name, target, src_dir_fd=fd, dst_dir_fd=fd)
            os.fsync(fd)
        finally:
            if name:
                try:
                    os.unlink(name, dir_fd=fd)
                except FileNotFoundError:
                    pass


def matches(value, pattern):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def private_ipv4(value):
    try:
        address = ipaddress.IPv4Address(value)
    except ipaddress.AddressValueError:
        return False
    return any(address in net for net in PRIVATE_NETWORKS)


def approved_retention(scope):
    retained = scope.get("retained_runtimes")
    require(isinstance(retained, list) and len(retained) <= 16
            and all(matches(item, UUID) for item in retained)
            and len(set(retained)) == len(retained), "invalid-retained-runtimes")
    if "isolated_retention" not in scope:
        return retained, None
    policy = scope["isolated_retention"]
    require(isinstance(policy, dict) and set(policy) == {
        "backend_id", "bind_address", "network_prefix", "port_min", "port_max", "runtimes", "network",
    }, "invalid-isolated-retention")
    transport = approved_backend_transport(scope)
    address = policy["bind_address"]
    require(matches(address, r"[0-9.]{7,15}") and private_ipv4(address)
            and transport is not None and address == transport["destination"].partition("@")[2]
            and matches(policy["backend_id"], REFER)
            and matches(policy["network_prefix"], r"[A-Za-z0-9][A-Za-z0-9_.-]{0,31}")
            and type(policy["port_min"]) is int and type(policy["port_max"]) is int
            and 1024 <= policy["port_min"] <= policy["port_max"] <= 65535,
            "invalid-isolated-runtime-policy")
    network = policy["network"]
    require(isinstance(network, dict) and set(network) == {
        "region", "vpc_id", "backend_instance", "control_instance", "control_sg",
        "control_address", "firewall_sha256",
    } and matches(network["region"], r"[a-z]{2}(?:-[a-z]+)+-[0-9]")
        and matches(network["vpc_id"], r"vpc-[a-f0-9]{8}(?:[a-f0-9]{9})?")
        and all(matches(network[key], r"i-[a-f0-9]{8}(?:[a-f0-9]{9})?")
                for key in ("backend_instance", "control_instance"))
        and network["backend_instance"] != network["control_instance"]
        and matches(network["control_sg"], r"sg-[a-f0-9]{8}(?:[a-f0-9]{9})?")
        and matches(network["control_address"], r"[0-9.]{7,15}") and private_ipv4(network["control_address"])
        and network["control_address"] != address
        and matches(network["firewall_sha256"], DOCKER_ID), "invalid-isolated-network-policy")
    runtimes = policy["runtimes"]
    require(isinstance(runtimes, list) and len(runtimes) == len(retained), "invalid-isolated-runtime-cohort")
    for item in runtimes:
        require(isinstance(item, dict) and set(item) == {
            "runtime_id", "deployment_id", "project_id", "workspace_id", "container_id", "image_id",
            "attempt", "container_port", "host_port", "started_at", "restart_count", "network_id", "health_path",
        } and all(matches(item[key], UUID) for key in ("runtime_id", "deployment_id", "project_id", "workspace_id"))
            and matches(item["container_id"], DOCKER_ID) and matches(item["image_id"], IMAGE_ID)
            and matches(item["network_id"], DOCKER_ID) and matches(item["started_at"], STARTED_AT)
            and type(item["attempt"]) is int and 1 <= item["attempt"] <= 2147483647
            and type(item["restart_count"]) is int and 0 <= item["restart_count"] <= 2147483647
            and type(item["container_port"]) is int and 1 <= item["container_port"] <= 65535
            and matches(item["health_path"], r"/[A-Za-z0-9/_.~-]{0,255}")
            and type(item["host_port"]) is int and policy["port_min"] <= item["host_port"] <= policy["port_max"],
            "invalid-isolated-runtime-approval")
    require({item["runtime_id"] for item in runtimes} == set(retained)
            and all(len({item[key] for item in runtimes}) == len(retained)
                    for key in ("deployment_id", "container_id", "host_port")), "invalid-isolated-runtime-cohort")
    return retained, policy


def load_scope(identity, mode, gate):
    scope = secure_json(scope_path())
    require(scope.get("old_sha") == OLD and scope.get("new_sha") == NEW
            and scope.get("mode") == mode
            and all(scope.get(key) == value for key, value in identity.items()), "unapproved-observer-scope")
    reference = scope.get("reference")
    require(isinstance(reference, str) and re.fullmatch(REFER, reference), "invalid-reference")
    interval = scope.get("interval_seconds")
    require(type(interval) is int and 1 <= interval <= 90, "unverified-observation-interval")
    if gate in ("queue-drain", "dependency-health") or (PHASE6 and
            (mode in STOPPED_MODES or gate == "submission-barrier")):
        require(type(scope.get("redis_port")) is int and 1 <= scope["redis_port"] <= 65535
                and type(scope.get("redis_db")) is int and 0 <= scope["redis_db"] <= 2147483647
                and isinstance(scope.get("redis_prefix"), str)
                and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", scope["redis_prefix"])
                and isinstance(scope.get("redis_username"), str)
                and re.fullmatch(REFER, scope["redis_username"])
                and isinstance(scope.get("redis_auth"), str) and scope["redis_auth"], "invalid-redis-scope")
    if gate == "database-outbox-drain" or (PHASE6 and "isolated_retention" in scope):
        expected = scope.get("expected_workloads")
        require(isinstance(expected, dict) and set(expected) == set(list(DB_TABLES)[:4])
                and all(type(n) is int and n >= 0 for n in expected.values()), "missing-approved-workload-counts")
        if PHASE6:
            approved_retention(scope)
    if PHASE6 and "isolated_retention" in scope:
        require(set(scope) <= set(identity) | {
            "old_sha", "new_sha", "mode", "redis_port", "redis_db", "redis_prefix", "redis_username", "redis_auth",
            "reference", "interval_seconds", "expected_workloads", "retained_runtimes", "isolated_retention",
            "backend_transport", "approved_repositories", "dependency_containers", "previous_worker_stopped",
        }, "unapproved-observer-scope")
    return scope


def queue_counts(scope):
    commands = ["ACL WHOAMI", f'SELECT {scope["redis_db"]}', "ROLE", "MULTI"]
    keys = []
    for queue in QUEUES:
        base = f'{scope["redis_prefix"]}:{queue}'
        commands.append(f"EXISTS {base}:meta")
        keys.append((queue, "initialized"))
        for state, (command, suffix) in STATES.items():
            commands.append(f"{command} {base}:{suffix}")
            keys.append((queue, state))
    commands.append("EXEC")
    lines = run(["redis-cli", "--json", "-h", "127.0.0.1", "-p", str(scope["redis_port"]),
                 "--user", scope["redis_username"]],
                "\n".join(commands) + "\n", {"REDISCLI_AUTH": scope["redis_auth"]}).splitlines()
    require(len(lines) == len(keys) + 5 and json.loads(lines[0]) == scope["redis_username"]
            and lines[1] == '"OK"', "redis-authentication-or-selection-failed")
    role = json.loads(lines[2])
    require(isinstance(role, list) and len(role) == 3 and role[0] == "master", "redis-replica-or-unknown")
    require(lines[3:-1] == ['"OK"'] + ['"QUEUED"'] * len(keys), "redis-transaction-failed")
    counts = json.loads(lines[-1])
    require(isinstance(counts, list) and len(counts) == len(keys)
            and all(type(n) is int and n >= 0 for n in counts), "invalid-queue-counts")
    require(all(count == 1 for (_, state), count in zip(keys, counts) if state == "initialized"),
            "missing-queue-metadata")
    return {f"{queue}.{state}": count for (queue, state), count in zip(keys, counts) if state != "initialized"}


def grouped_sql(table):
    return f"SELECT '{table}.status.' || status::text, count(*) FROM public.{table} GROUP BY status;"


def lease_sql(table, columns):
    condition = " OR ".join(f'"{column}" IS NOT NULL' for column in columns)
    return f"SELECT '{table}.leases', count(*) FROM public.{table} WHERE {condition};"


def postgres_target():
    password_file = pg_pass_path()
    service_file = pg_service_path()
    verify_private_file(password_file.lstat())
    service = configparser.ConfigParser(interpolation=None, strict=True)
    with os.fdopen(os.open(service_file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), encoding="ascii") as file:
        verify_private_file(os.fstat(file.fileno()))
        content = file.read(4097)
        require(len(content) <= 4096, "invalid-postgres-service")
        service.read_string(content)
    require(service.sections() == ["cloudpilot-release-observer"] and not service.defaults(),
            "invalid-postgres-service")
    target = service["cloudpilot-release-observer"]
    require(set(target) == {"host", "port", "dbname", "user"}
            and target["host"] == "127.0.0.1"
            and re.fullmatch(r"[0-9]{1,5}", target["port"])
            and 1 <= int(target["port"]) <= 65535
            and all(re.fullmatch(REFER, target[key]) for key in ("dbname", "user")),
            "invalid-postgres-service")
    return target


def postgres_environment(target):
    return {"PGHOST": target["host"], "PGPORT": target["port"], "PGDATABASE": target["dbname"],
            "PGUSER": target["user"], "PGPASSFILE": str(pg_pass_path()), "PGCONNECT_TIMEOUT": "3"}


def migration_target(observer):
    target = secure_json(CONSOLE_INPUTS / "migration.json")
    require(observer["host"] == "127.0.0.1"
            and type(target.get("port")) is int
            and (int(observer["port"]), observer["dbname"]) == (target["port"], target.get("database")),
            "observer-migration-target-mismatch")
    require(all(type(target.get(key)) is int and target[key] > 0 for key in ("system_identifier", "database_oid")),
            "invalid-observer-database-pin")
    require(all(isinstance(target.get(key), str) and re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_-]{0,62}", target[key])
                for key in ("api_db_role", "worker_db_role")), "invalid-observer-application-role")
    return target


def postgres(sql):
    target = postgres_target()
    prologue = """BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '3000ms';
SET LOCAL lock_timeout = '1000ms';
SET LOCAL row_security = off;
SET LOCAL search_path = pg_catalog;
SELECT 'primary', CASE WHEN pg_is_in_recovery() THEN 0 ELSE 1 END;
"""
    prologue += f"""SELECT 'observer', CASE WHEN current_user = '{target["user"]}' THEN 1 ELSE 0 END;
"""
    if PHASE6:
        pinned = migration_target(target)
        prologue += f"""
SELECT 'pinned_database', CASE WHEN current_database() = '{pinned["database"]}'
  AND session_user = current_user
  AND (SELECT oid FROM pg_database WHERE datname = current_database()) = {pinned["database_oid"]}
  AND (SELECT system_identifier FROM pg_control_system()) = {pinned["system_identifier"]}
  THEN 1 ELSE 0 END;
"""
    output = run(["psql", "-X", "-w", "-q", "-A", "-t", "-F", "|", "-v", "ON_ERROR_STOP=1"],
                 prologue + sql + "\nCOMMIT;\n",
                 postgres_environment(target))
    rows = {}
    for line in output.splitlines():
        key, separator, count = line.partition("|")
        if PHASE6 and separator and key == "retained_runtime_rows" and key not in rows:
            rows[key] = json.loads(count, object_pairs_hook=unique_dict)
            continue
        require(separator and re.fullmatch(r"[a-z_]+(?:\.(?:leases|status\.[A-Z_]+))?", key)
                and re.fullmatch(r"[0-9]+", count) and key not in rows, "invalid-database-counts")
        rows[key] = int(count)
    require(rows.pop("primary", 0) == 1, "database-replica-or-unknown")
    require(rows.pop("observer", 0) == 1, "database-observer-identity-mismatch")
    if PHASE6:
        require(rows.pop("pinned_database", 0) == 1, "observer-database-identity-mismatch")
    return rows


def database_counts(scope):
    queries = []
    for table, (_, *columns) in DB_TABLES.items():
        queries.append(grouped_sql(table))
        if columns:
            queries.append(lease_sql(table, columns))
    if PHASE6:
        retained, policy = approved_retention(scope)
        queries.append(retained_workload_query(retained, policy))
    counts = postgres("\n".join(queries))
    if PHASE6:
        require(counts["retained_runtimes"] == len(retained)
                and counts["retained_deployments"] == len(retained)
                and counts.get("deployment_runtime_instances.status.RUNNING", 0) == len(retained)
                and counts.get("deployments.status.RUNNING", 0) == len(retained), "unapproved-running-workload")
    for table, (allowed, *columns) in DB_TABLES.items():
        prefix = f"{table}.status."
        statuses = PHASE6_TERMINAL.get(table, {allowed}) if PHASE6 else {allowed}
        cohort = [count for key, count in counts.items() if key.startswith(prefix)]
        require(all(key[len(prefix):] in statuses for key in counts if key.startswith(prefix)),
                "unexpected-database-status")
        if columns:
            require(counts.get(f"{table}.leases") == 0, "database-leases-present")
        if table in scope["expected_workloads"]:
            require(sum(cohort) == scope["expected_workloads"][table],
                    "workload-cohort-mismatch")
    runtime_rows = counts.pop("retained_runtime_rows", None)
    if PHASE6 and retained and policy is None:
        require(isinstance(runtime_rows, list) and len(runtime_rows) == len(retained),
                "missing-loopback-runtime-observations")
        counts["loopback_runtime_binding"] = observe_loopback_retention(runtime_rows)
    return counts


def retained_workload_query(retained, policy):
    local_rows = policy is None and bool(retained)
    if policy is None:
        pinned = ", ".join(f"'{item}'::uuid" for item in retained) or "NULL::uuid"
        predicate = f"""r.id IN ({pinned}) AND r."hostBindingAddress" = '127.0.0.1'
 AND r."hostPort" BETWEEN 1 AND 65535"""
        approved = ""
    else:
        # The approval has already validated every literal's type and alphabet. Use one
        # composite comparison so IDs or ports cannot be borrowed from another approved row.
        values = ",\n".join(
            f"""('{i["runtime_id"]}'::uuid, '{i["deployment_id"]}'::uuid, '{i["project_id"]}'::uuid,
 '{i["workspace_id"]}'::uuid, '{i["container_id"]}', '{i["image_id"]}', {i["attempt"]},
 {i["container_port"]}, {i["host_port"]}, '{policy["network_prefix"]}-net-{i["project_id"]}')"""
            for i in policy["runtimes"])
        approved = f"""
JOIN public.projects p ON p.id = r."projectId" AND p."workspaceId" = r."workspaceId"
JOIN public.deployment_builds b ON b.id = r."buildId" AND b."deploymentId" = r."deploymentId"
 AND b."projectId" = r."projectId" AND b."workspaceId" = r."workspaceId"
 AND b.status = 'SUCCEEDED' AND b."imageId" = r."imageId"
"""
        predicate = "false"
        if values:
            approved += f"""
JOIN (VALUES {values}) AS a(id, deployment, project, workspace, container, image, attempt,
                            container_port, host_port, network)
 ON (r.id, r."deploymentId", r."projectId", r."workspaceId", r."containerId", r."imageId",
     r."runtimeAttempt", r."containerPort", r."hostPort", r."networkName")
  = (a.id, a.deployment, a.project, a.workspace, a.container, a.image,
     a.attempt, a.container_port, a.host_port, a.network)
"""
            predicate = f"""r."hostBindingAddress" = '{policy["bind_address"]}'
 AND r."hostPort" BETWEEN {policy["port_min"]} AND {policy["port_max"]}"""
    projection = """r.id, r."deploymentId", r."projectId", r."workspaceId", r."runtimeAttempt",
 r."containerId", r."imageId", r."containerPort", r."hostPort", r."networkName" """ if local_rows else 'r."deploymentId"'
    rows = """
UNION ALL SELECT 'retained_runtime_rows', COALESCE(jsonb_agg(eligible), '[]'::jsonb)::text FROM eligible
""" if local_rows else ""
    return f"""
WITH eligible AS (
SELECT {projection} FROM public.deployment_runtime_instances r
JOIN public.deployments d ON d.id = r."deploymentId" AND d."projectId" = r."projectId"
 AND d."workspaceId" = r."workspaceId"
{approved}
WHERE {predicate} AND r.status = 'RUNNING' AND d.status = 'RUNNING' AND r."readyAt" IS NOT NULL
)
SELECT 'retained_runtimes', count(*)::text FROM eligible
UNION ALL SELECT 'retained_deployments', count(DISTINCT "deploymentId")::text FROM eligible
{rows};
"""


def observe_loopback_retention(rows):
    pinned = {row["containerId"] for row in rows}
    require(len(pinned) == len(rows) and all(matches(container, DOCKER_ID) for container in pinned),
            "invalid-loopback-container-identity")
    live = run(["docker", "ps", "--no-trunc", "--filter", "label=cloudpilot.managed=true", "--format", "{{.ID}}"])
    require(set(live.splitlines()) == pinned, "unapproved-loopback-runtime-cohort")
    projection = ('[ {{json .Id}}, {{json .Image}}, {{json .Config.Labels}}, {{json .State}},'
                  ' {{json .HostConfig.Privileged}}, {{json .NetworkSettings.Ports}}, {{json .RestartCount}} ]')
    output = run(["docker", "container", "inspect", "--format", projection, *sorted(pinned)])
    observations = {}
    for line in output.splitlines():
        container, image, labels, state, privileged, ports, restarts = json.loads(line, object_pairs_hook=unique_dict)
        require(container not in observations, "duplicate-loopback-runtime-observation")
        observations[container] = (image, labels, state, privileged, ports, restarts)
    require(observations.keys() == pinned, "unapproved-loopback-runtime-cohort")
    stable = []
    for row in sorted(rows, key=lambda item: item["id"]):
        container = row["containerId"]
        image, labels, state, privileged, ports, restarts = observations[container]
        expected = {"cloudpilot.managed": "true", "cloudpilot.runtimeInstanceId": row["id"],
                    "cloudpilot.deploymentId": row["deploymentId"], "cloudpilot.projectId": row["projectId"],
                    "cloudpilot.workspaceId": row["workspaceId"], "cloudpilot.attempt": str(row["runtimeAttempt"])}
        require(all(labels.get(key) == value for key, value in expected.items())
                and matches(image, IMAGE_ID) and image == row["imageId"] and privileged is False
                and state.get("Running") is True and state.get("Status") == "running"
                and matches(state.get("StartedAt"), STARTED_AT) and type(restarts) is int and restarts >= 0
                and type(row["containerPort"]) is int and 1 <= row["containerPort"] <= 65535
                and {port: value for port, value in ports.items() if value is not None} == {f"{row['containerPort']}/tcp": [
                    {"HostIp": "127.0.0.1", "HostPort": str(row["hostPort"])}]},
                "unapproved-loopback-runtime-observation")
        stable.append((row, state["StartedAt"], restarts))
    return hashlib.sha256(json.dumps(stable, sort_keys=True).encode("ascii")).hexdigest()


def require_dispatch_settled():
    presence = postgres("""
SELECT 'durable_tables', count(*) FROM (VALUES
    (to_regclass('public.maintenance_admission')),
    (to_regclass('public.runtime_lifecycle_intents')),
    (to_regclass('public.runtime_dispatch_outbox'))
) AS tables(name) WHERE name IS NOT NULL;
""")
    if presence == {"durable_tables": 0}:
        return {}
    require(presence == {"durable_tables": 3}, "incomplete-durable-dispatch-schema")
    counts = postgres("""
SELECT 'closed_admission', count(*) FROM public.maintenance_admission WHERE singleton AND NOT open;
SELECT 'unsettled_intents', count(*) FROM public.runtime_lifecycle_intents WHERE state IN ('PENDING','ISSUING','REVIEW');
SELECT 'scheduled_dispatch', count(*) FROM public.runtime_dispatch_outbox WHERE "nextAttemptAt" IS NOT NULL;
""")
    require(counts == {"closed_admission": 1, "unsettled_intents": 0, "scheduled_dispatch": 0},
            "durable-admission-or-dispatch-unsettled")
    return counts


def recovery_counts(_scope):
    columns = ("leaseOwnerId", "leaseToken", "leaseExpiresAt")
    counts = postgres("\n".join([
        grouped_sql(RECOVERY_TABLE),
        lease_sql(RECOVERY_TABLE, columns),
        lease_sql("deployment_health_states", columns),
    ]))
    require(all(counts.get(f"{table}.leases") == 0
                for table in (RECOVERY_TABLE, "deployment_health_states")), "recovery-leases-present")
    allowed = {f"{RECOVERY_TABLE}.status.{status}" for status in ("SUCCEEDED", "FAILED", "CANCELLED")}
    require(all(key.endswith(".leases") or key in allowed for key in counts), "active-or-unknown-recovery")
    return counts


def nft_policy(document, api_uid):
    """Compare the exact provisioned chains, ordered matches and verdicts."""
    table = {"family": "inet", "name": "cloudpilot_metadata"}
    scope = {"family": "inet", "table": table["name"]}
    chains = {"forward_imds": ("forward", -300), "output_imds": ("output", -10)}
    expected = [{"table": table}]
    for name, (hook, priority) in chains.items():
        expected.append({"chain": {**scope, "name": name, "type": "filter", "hook": hook,
                                   "prio": priority, "policy": "accept"}})
        rules = [("ip", "169.254.169.254", None, "drop"), ("ip6", "fd00:ec2::254", None, "drop")]
        if hook == "output":
            rules[:0] = [("ip", "169.254.169.254", uid, "accept") for uid in (0, api_uid)]
        for family, address, uid, verdict in rules:
            matches = [{"match": {"op": "==", "left": {"payload": {"protocol": family, "field": "daddr"}},
                                  "right": address}}]
            if uid is not None:
                matches.append({"match": {"op": "==", "left": {"meta": {"key": "skuid"}}, "right": uid}})
            expected.append({"rule": {**scope, "chain": name, "expr": [*matches, {"counter": {}}, {verdict: None}]}})
    actual = []
    for entry in document["nftables"]:
        if set(entry) == {"metainfo"}:
            continue
        require(len(entry) == 1, "firewall-policy-mismatch")
        kind, body = next(iter(entry.items()))
        body = dict(body)
        body.pop("handle", None)
        for expression in body.get("expr", []):
            if "counter" in expression:
                expression["counter"] = {}
        actual.append({kind: body})
    for kind in ("table", "chain"):
        require([entry for entry in actual if kind in entry] == [
            entry for entry in expected if kind in entry], "firewall-policy-mismatch")
    for name in chains:
        require([entry for entry in actual if entry.get("rule", {}).get("chain") == name] == [
            entry for entry in expected if entry.get("rule", {}).get("chain") == name],
            "firewall-policy-mismatch")
    require(len(actual) == len(expected), "firewall-policy-mismatch")


def nft_hook_reachability(document):
    priorities = {"forward": -300, "output": -10}
    require(isinstance(document, dict) and isinstance(document.get("nftables"), list),
            "firewall-hook-order-unverified")
    for entry in document["nftables"]:
        require(isinstance(entry, dict) and "flowtable" not in entry, "firewall-flowtable-unreviewed")
        chain = entry.get("chain")
        if not isinstance(chain, dict) or chain.get("hook") not in priorities:
            continue
        hook = chain["hook"]
        priority = chain.get("prio")
        require(type(priority) is int, "firewall-hook-order-unverified")
        if chain.get("table") == "cloudpilot_metadata":
            require(priority == priorities[hook], "firewall-hook-order-unverified")
        else:
            require(priority != priorities[hook], "firewall-hook-order-unverified")


def iptables_chain_rules(rules, chain):
    result = []
    for raw in rules.splitlines():
        match = re.fullmatch(r"(?:\[(\d+):(\d+)\]\s+)?(-A\s+\S+.*)", raw)
        if match and match.group(3).split()[1] == chain:
            result.append((match.group(3), int(match.group(1) or 0)))
    return result


def docker_forwarding(rules):
    filter_table = re.search(r"(?ms)^\*filter\r?\n(.*?)^COMMIT\r?$", rules)
    require(filter_table is not None, "docker-forwarding-order-unverified")
    filter_rules = filter_table.group(1)
    policies = re.findall(r"^:FORWARD\s+(\S+)", filter_rules, re.MULTILINE)
    forward = iptables_chain_rules(filter_rules, "FORWARD")
    docker = iptables_chain_rules(filter_rules, "DOCKER-USER")
    require(policies == ["DROP"] and forward
            and forward[0][0] == "-A FORWARD -j DOCKER-USER"
            and len(docker) == 2
            and docker[0][0] == "-A DOCKER-USER -d 169.254.169.254/32 -j DROP"
            and docker[1][0] == "-A DOCKER-USER -j RETURN",
            "docker-forwarding-order-unverified")
    return docker[1][1]


def docker_nat_topology(rules, subnet, published):
    network = ipaddress.ip_network(subnet, strict=True)
    nat_rules = []
    for raw, _ in iptables_chain_rules(rules, "DOCKER"):
        nat_rules.append(shlex.split(raw))
    for host_port, (container_ip, container_port) in published.items():
        matches = [tokens for tokens in nat_rules if "-j" in tokens and tokens[tokens.index("-j") + 1] == "DNAT"
                   and "--dport" in tokens and tokens[tokens.index("--dport") + 1] == str(host_port)]
        require(len(matches) == 1, "docker-nat-port-unverified")
        tokens = matches[0]
        require("-d" in tokens and tokens[tokens.index("-d") + 1] == "127.0.0.1/32"
                and "--to-destination" in tokens
                and tokens[tokens.index("--to-destination") + 1] == f"{container_ip}:{container_port}",
                "docker-nat-port-unverified")
    postrouting = [shlex.split(raw) for raw, _ in iptables_chain_rules(rules, "POSTROUTING")]
    source = str(network)
    require(any("-s" in tokens and tokens[tokens.index("-s") + 1] == source and "-j" in tokens
                and tokens[tokens.index("-j") + 1] == "MASQUERADE" for tokens in postrouting),
            "docker-nat-masquerade-unverified")
    prerouting = [shlex.split(raw) for raw, _ in iptables_chain_rules(rules, "PREROUTING")]
    output = [shlex.split(raw) for raw, _ in iptables_chain_rules(rules, "OUTPUT")]
    require(any("-j" in tokens and tokens[tokens.index("-j") + 1] == "DOCKER" for tokens in prerouting)
            and any("-j" in tokens and tokens[tokens.index("-j") + 1] == "DOCKER" for tokens in output),
            "docker-nat-dispatch-unverified")


def nft_rule_counters(document, chain):
    counters = []
    for entry in document["nftables"]:
        rule = entry.get("rule")
        if not isinstance(rule, dict) or rule.get("chain") != chain:
            continue
        counter = next((expression["counter"] for expression in rule.get("expr", [])
                        if isinstance(expression, dict) and "counter" in expression), None)
        require(isinstance(counter, dict) and type(counter.get("packets")) is int,
                "firewall-counter-unavailable")
        counters.append(counter["packets"])
    return counters


def increase_counter(chain, index, before):
    after = nft_rule_counters(
        json.loads(run(["nft", "-j", "-n", "list", "table", "inet", "cloudpilot_metadata"])), chain)
    require(index < len(before) and index < len(after) and after[index] > before[index],
            "firewall-rule-unreachable")


def metadata_probe(identity, address, ipv6=False):
    script = (
        "import socket,sys\n"
        "family=socket.AF_INET6 if sys.argv[2]=='6' else socket.AF_INET\n"
        "target=(sys.argv[1],80,0,0) if family==socket.AF_INET6 else (sys.argv[1],80)\n"
        "s=socket.socket(family,socket.SOCK_STREAM);s.settimeout(1)\n"
        "try:s.connect(target)\n"
        "except OSError:sys.exit(0)\n"
        "sys.exit(1)\n"
    )
    command = ["python3", "-I", "-c", script, address, "6" if ipv6 else "4"]
    if identity == "root":
        run(command)
    else:
        run(["runuser", "-u", identity, "--", *command])


def verify_service_network_and_identities(allow_stopped=False, stopped_worker=False):
    host_namespace = os.stat("/proc/1/ns/net").st_ino
    identities = {}
    for role in ("api", "web", "worker"):
        account = f"cloudpilot-{role}"
        unit = f"{account}.service"
        state = unit_property(unit, "ActiveState")
        require(unit_property(unit, "User") == account
                and unit_property(unit, "Group") == account, "firewall-service-identity")
        uid = run(["id", "-u", account])
        group = run(["id", "-g", account])
        require(re.fullmatch(UID, uid) and re.fullmatch(UID, group), "firewall-service-identity")
        pid = unit_property(unit, "MainPID")
        if state == "active" and unit_property(unit, "SubState") == "running":
            require(re.fullmatch(UID, pid), "firewall-service-process")
            status = dict(line.split(":", 1) for line in (Path("/proc") / pid / "status").read_text().splitlines()
                          if ":" in line)
            require(status["Uid"].split()[1] == uid and status["Gid"].split()[1] == group
                    and os.stat(Path("/proc") / pid / "ns/net").st_ino == host_namespace,
                    "firewall-service-identity")
        else:
            require((allow_stopped and state in ("inactive", "failed")
                     or stopped_worker and role == "worker" and state == "inactive") and pid == "0",
                    "firewall-service-process")
        identities[role] = int(uid)
    require(len(set(identities.values())) == 3, "firewall-service-identity")
    return identities


def docker_fixture_topology():
    expected = {"release-fixture-pg": ("5432/tcp", "55432"),
                "release-fixture-redis": ("6379/tcp", "56379")}
    published = {}
    namespace_ids = set()
    network_info = json.loads(run(["docker", "network", "inspect", "bridge"]))[0]
    require(network_info.get("Driver") == "bridge" and network_info.get("Scope") == "local"
            and network_info.get("EnableIPv6") is False
            and network_info.get("Internal") is False, "docker-network-topology-unverified")
    configuration = network_info.get("IPAM", {}).get("Config", [])
    require(len(configuration) == 1, "docker-network-topology-unverified")
    subnet = configuration[0].get("Subnet")
    ipaddress.ip_network(subnet, strict=True)
    network_id = network_info.get("Id")
    for name, (container_port, host_port) in expected.items():
        item = json.loads(run(["docker", "inspect", name]))[0]
        require(item.get("State", {}).get("Running") is True
                and item.get("HostConfig", {}).get("NetworkMode") in ("default", "bridge")
                and item.get("HostConfig", {}).get("Privileged") is False,
                "docker-container-topology-unverified")
        binding = item.get("NetworkSettings", {}).get("Ports", {}).get(container_port)
        require(isinstance(binding, list) and len(binding) == 1
                and binding[0] == {"HostIp": "127.0.0.1", "HostPort": host_port},
                "docker-port-exposure-unverified")
        networks = item["NetworkSettings"].get("Networks", {})
        bridge = networks.get("bridge")
        require(set(networks) == {"bridge"} and bridge and bridge.get("NetworkID") == network_id,
                "docker-network-topology-unverified")
        container_ip = bridge.get("IPAddress")
        require(ipaddress.ip_address(container_ip) in ipaddress.ip_network(subnet),
                "docker-network-topology-unverified")
        pid = item.get("State", {}).get("Pid")
        require(type(pid) is int and pid > 1, "docker-container-topology-unverified")
        namespace_id = os.stat(f"/proc/{pid}/ns/net").st_ino
        require(namespace_id != os.stat("/proc/1/ns/net").st_ino and namespace_id not in namespace_ids,
                "docker-network-namespace-unverified")
        namespace_ids.add(namespace_id)
        published[int(host_port)] = (container_ip, int(container_port.split("/")[0]))
    return subnet, published, item["State"]["Pid"]


def verify_metadata_reachability(service_ids, container_pid):
    require("cpmeta0" in run(["ip", "route", "get", "169.254.169.254"]),
            "rehearsal-metadata-route-unverified")
    require("cpmeta0" in run(["ip", "-6", "route", "get", "fd00:ec2::254"]),
            "rehearsal-metadata-route-unverified")
    cases = (("root", 0, "169.254.169.254", False, 0),
             ("cloudpilot-api", service_ids["api"], "169.254.169.254", False, 1),
             ("cloudpilot-web", service_ids["web"], "169.254.169.254", False, 2),
             ("cloudpilot-worker", service_ids["worker"], "169.254.169.254", False, 2),
             ("root", 0, "fd00:ec2::254", True, 3),
             ("cloudpilot-api", service_ids["api"], "fd00:ec2::254", True, 3),
             ("cloudpilot-web", service_ids["web"], "fd00:ec2::254", True, 3),
             ("cloudpilot-worker", service_ids["worker"], "fd00:ec2::254", True, 3))
    for identity, uid, address, ipv6, rule_index in cases:
        require(run(["id", "-u", identity]) == str(uid), "firewall-service-identity")
        before = nft_rule_counters(json.loads(run(
            ["nft", "-j", "-n", "list", "table", "inet", "cloudpilot_metadata"])), "output_imds")
        metadata_probe(identity, address, ipv6)
        increase_counter("output_imds", rule_index, before)
    before = nft_rule_counters(json.loads(run(
        ["nft", "-j", "-n", "list", "table", "inet", "cloudpilot_metadata"])), "forward_imds")
    run(["nsenter", f"--net=/proc/{container_pid}/ns/net", "--",
         "runuser", "-u", "rehearsal-producer", "--", "python3", "-I", "-c",
         "import socket,sys\n"
         "try:socket.create_connection(('169.254.169.254',80),timeout=1)\n"
         "except OSError:sys.exit(0)\n"
         "sys.exit(1)"], deadline=5)
    increase_counter("forward_imds", 0, before)


def verify_docker_egress_nat(container_pid):
    require(run(["sysctl", "-n", "net.ipv4.ip_forward"]) == "1", "docker-forwarding-disabled")
    before_forwarding = docker_forwarding(run(["iptables-save", "-c"]))
    server = (
        "import socket\n"
        "s=socket.socket();s.bind(('198.18.0.2',0));s.listen(1)\n"
        "print(s.getsockname()[1],flush=True)\n"
        "c,_=s.accept();print(c.getpeername()[0],flush=True);c.close();s.close()\n"
    )
    process = subprocess.Popen(
        ["ip", "netns", "exec", "cloudpilot-release-nat", "python3", "-I", "-c", server],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=ENVIRONMENT)
    try:
        require(process.stdout is not None and select.select([process.stdout], [], [], 5)[0],
                "docker-nat-probe-timeout")
        port = process.stdout.readline().strip()
        require(re.fullmatch(r"[1-9][0-9]{0,4}", port) and int(port) <= 65535,
                "docker-nat-probe-unavailable")
        command = ["nsenter", f"--net=/proc/{container_pid}/ns/net", "--",
                   "runuser", "-u", "rehearsal-producer", "--", "python3", "-I", "-c",
                   "import socket,sys; s=socket.create_connection(('198.18.0.2',int(sys.argv[1])),timeout=3); s.close()",
                   port]
        try:
            client = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                    env=ENVIRONMENT, text=True, timeout=5)
        except subprocess.TimeoutExpired:
            raise Refusal("docker-nat-probe-timeout") from None
        except OSError:
            raise Refusal("docker-nat-probe-unavailable") from None
        if client.returncode != 0:
            details = client.stderr.rstrip().splitlines()
            if details:
                print(f"Disposable Docker NAT client probe: {details[-1][:256]}", file=sys.stderr)
            raise Refusal("docker-nat-client-unverified") from None
        output, _ = process.communicate(timeout=5)
        require(process.returncode == 0 and output.strip() == "198.18.0.1",
                "docker-nat-source-unverified")
        require(docker_forwarding(run(["iptables-save", "-c"])) > before_forwarding,
                "docker-forwarding-unreachable")
    except subprocess.TimeoutExpired:
        raise Refusal("docker-nat-probe-timeout") from None
    finally:
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=2)


def firewall_check(mode="preflight", *, stopped_worker=False):
    require(mode in MODES, "invalid-evidence-mode")
    require(rehearsal_run_id() is not None, "firewall-topology-review-required")
    identities = verify_service_network_and_identities(allow_stopped=mode in STOPPED_MODES,
                                                       stopped_worker=stopped_worker)
    nft_policy(json.loads(run(["nft", "-j", "-n", "list", "table", "inet", "cloudpilot_metadata"])),
               identities["api"])
    nft_hook_reachability(json.loads(run(["nft", "-j", "-n", "list", "ruleset"])))
    docker_forwarding(run(["iptables-save", "-c"]))
    subnet, published, container_pid = docker_fixture_topology()
    docker_nat_topology(run(["iptables-save", "-t", "nat", "-c"]), subnet, published)
    verify_docker_egress_nat(container_pid)
    verify_metadata_reachability(identities, container_pid)


def identity_check():
    root = "/home/ubuntu/CloudPilot"
    for role in ("api", "web", "worker"):
        account = f"cloudpilot-{role}"
        unit = f"{account}.service"
        expected = {
            "ActiveState": "active", "SubState": "running", "User": account,
            "Group": account, "WorkingDirectory": root, "NeedDaemonReload": "no",
            "NoNewPrivileges": "yes",
        }
        require(all(unit_property(unit, key) == value for key, value in expected.items()),
                "service-identity-or-directory-mismatch")
        invocation = unit_property(unit, "InvocationID")
        pid = unit_property(unit, "MainPID")
        require(re.fullmatch(UID, pid) and re.fullmatch(r"[0-9a-f]{32}", invocation)
                and int(invocation, 16), "invalid-service-process")
        uid = run(["id", "-u", account])
        group = run(["getent", "-s", "files", "group", account]).split(":")
        require(len(group) == 4 and re.fullmatch(UID, uid) and re.fullmatch(UID, group[2]),
                "invalid-service-account")
        process = Path("/proc") / pid
        status = dict(line.split(":", 1) for line in (process / "status").read_text().splitlines() if ":" in line)
        require(status["Uid"].split()[1] == uid and status["Gid"].split()[1] == group[2]
                and status["NoNewPrivs"].strip() == "1"
                and (Path(os.readlink(process / "cwd"))).is_relative_to(root),
                "effective-process-identity-mismatch")
        docker = run(["getent", "-s", "files", "group", "docker"]).split(":")
        require(len(docker) == 4 and re.fullmatch(UID, docker[2])
                and (docker[2] in status["Groups"].split()) == (role == "worker"),
                "unexpected-docker-group")
        require(unit_property(unit, "InvocationID") == invocation
                and unit_property(unit, "MainPID") == pid, "service-process-changed")
    raise Refusal("artifact-permissions-and-unit-sources-review-required")


def dependency_check():
    before = scope_identity()
    require(scope_identity() == before, "dependency-invocation-changed")
    raise Refusal("authoritative-container-health-unavailable")


def console_containers(scope):
    dependencies = scope.get("dependency_containers")
    require(isinstance(dependencies, dict) and set(dependencies) == {"postgres", "redis"}
            and all(isinstance(value, str) and re.fullmatch(r"[a-f0-9]{64}", value)
                    for value in dependencies.values()) and len(set(dependencies.values())) == 2,
            "unapproved-dependency-containers")
    migration = secure_json(CONSOLE_INPUTS / "migration.json")
    pg = postgres_target()
    require((int(pg["port"]), pg["dbname"]) == (migration.get("port"), migration.get("database")),
            "observer-migration-target-mismatch")
    bindings = {"postgres": (5432, int(pg["port"])), "redis": (6379, scope["redis_port"])}
    snapshots = []
    for role, (internal, external) in bindings.items():
        item = json.loads(run(["docker", "inspect", dependencies[role]]))[0]
        state = item["State"]
        require(item["Id"] == dependencies[role] and state["Running"] is True
                and state["Status"] == "running" and state.get("Health", {}).get("Status", "healthy") == "healthy"
                and item["HostConfig"]["Privileged"] is False, "dependency-container-not-ready")
        settings = item["NetworkSettings"]
        require(settings["Ports"] == {f"{internal}/tcp": [{"HostIp": "127.0.0.1", "HostPort": str(external)}]}
                and len(settings["Networks"]) == 1, "dependency-port-or-network-unapproved")
        endpoint = next(iter(settings["Networks"].values()))
        network = json.loads(run(["docker", "network", "inspect", endpoint["NetworkID"]]))[0]
        ipam = network["IPAM"]["Config"]
        require(network["Id"] == endpoint["NetworkID"] and network["Driver"] == "bridge"
                and network["Scope"] == "local" and not network["EnableIPv6"] and not network["Internal"]
                and len(ipam) == 1 and isinstance(state["Pid"], int) and state["Pid"] > 1,
                "dependency-network-unapproved")
        subnet = ipam[0]["Subnet"]
        pid = state["Pid"]
        namespace = os.stat(f"/proc/{pid}/ns/net").st_ino
        require(namespace != os.stat("/proc/1/ns/net").st_ino
                and ipaddress.ip_address(endpoint["IPAddress"]) in ipaddress.ip_network(subnet),
                "dependency-namespace-unapproved")
        snapshots.append((item["Id"], pid, namespace, subnet, external, endpoint["IPAddress"], internal))
    require(snapshots[0][2] != snapshots[1][2], "dependency-namespace-unapproved")
    return tuple(snapshots)


def console_dependency_health(scope):
    containers = console_containers(scope)
    require(postgres("SELECT 'connected', 1;") == {"connected": 1}, "postgres-readiness-unverified")
    queue_counts(scope)
    return containers


def console_firewall(mode, scope):
    stopped_worker = stopped_previous_worker_requested(mode, scope)
    if stopped_worker:
        verify_stopped_previous_worker(mode, scope)
    if rehearsal_run_id() is not None:
        firewall_check(mode, stopped_worker=stopped_worker)
        return ()
    identities = verify_service_network_and_identities(allow_stopped=mode in STOPPED_MODES,
                                                       stopped_worker=stopped_worker)
    nft_policy(json.loads(run(["nft", "-j", "-n", "list", "table", "inet", "cloudpilot_metadata"])), identities["api"])
    nft_hook_reachability(json.loads(run(["nft", "-j", "-n", "list", "ruleset"])))
    docker_forwarding(run(["iptables-save", "-c"]))
    containers = console_containers(scope)
    nat = run(["iptables-save", "-t", "nat", "-c"])
    for _, _, _, subnet, port, ip, internal in containers:
        docker_nat_topology(nat, subnet, {port: (ip, internal)})
    require(run(["sysctl", "-n", "net.ipv4.ip_forward"]) == "1", "docker-forwarding-disabled")
    metadata_table = ["nft", "-j", "-n", "list", "table", "inet", "cloudpilot_metadata"]
    for role in ("web", "worker"):
        before = nft_rule_counters(json.loads(run(metadata_table)), "output_imds")
        metadata_probe(f"cloudpilot-{role}", "169.254.169.254")
        increase_counter("output_imds", 2, before)
        metadata_probe(f"cloudpilot-{role}", "fd00:ec2::254", ipv6=True)
    for _, pid, _, _, _, _, _ in containers:
        before = nft_rule_counters(json.loads(run(metadata_table)), "forward_imds")
        run(["nsenter", f"--net=/proc/{pid}/ns/net", "--", "runuser", "-u", "cloudpilot-web", "--",
             "python3", "-I", "-c", "import socket,sys\n"
             "try: socket.create_connection(('169.254.169.254',80),timeout=1)\n"
             "except OSError: sys.exit(0)\n"
             "sys.exit(1)"], deadline=5)
        increase_counter("forward_imds", 0, before)
    return containers


def service_properties(unit):
    service = "org.freedesktop.systemd1"
    name = unit.replace("-", "_2d").replace(".", "_2e")
    reply = json.loads(run(["busctl", "--system", "--json=short", "call", service, f"/org/freedesktop/systemd1/unit/{name}",
                            "org.freedesktop.DBus.Properties", "GetAll", "s", f"{service}.Service"]))
    require(reply["type"] == "a{sv}" and len(reply["data"]) == 1, "invalid-service-environment")
    return reply["data"][0]


def unit_environment_files(unit):
    properties = service_properties(unit)
    require(properties["EnvironmentFiles"]["type"] == "a(sb)", "invalid-service-environment")
    return properties["EnvironmentFiles"]["data"]


def unit_dependency_environment(unit, keys=DEPENDENCY_ENV):
    properties = service_properties(unit)

    def value(key, signature):
        require(properties[key]["type"] == signature, "invalid-service-environment")
        return properties[key]["data"]

    require(value("PAMName", "s") == ""
            and not keys.intersection(value("PassEnvironment", "as"))
            and not keys.intersection(entry.split("=", 1)[0] for entry in value("UnsetEnvironment", "as")),
            "ambiguous-service-dependency-environment")
    values = {}
    for entry in value("Environment", "as"):
        key, _, configured = entry.partition("=")
        if key in keys:
            require(key not in values, "ambiguous-service-dependency-environment")
            values[key] = configured
    for path, optional in value("EnvironmentFiles", "a(sb)"):
        require(re.fullmatch(r"/[A-Za-z0-9_./-]+", path) and ".." not in Path(path).parts,
                "invalid-service-environment-file")
        try:
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
                info = os.fstat(file.fileno())
                require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022,
                        "unsafe-service-environment-file")
                raw = file.read(1_048_577)
        except FileNotFoundError:
            require(optional, "missing-service-environment-file")
            continue
        require(len(raw) <= 1_048_576, "oversized-service-environment-file")
        assigned = set()
        # Use the same restricted assignment syntax as the runner's unit fingerprints.
        for line in raw.decode("utf-8").split("\n"):
            line = line.removesuffix("\r")
            if not line or line.startswith("#"):
                continue
            entry = re.fullmatch(r"([A-Za-z_][A-Za-z_0-9]*)=([A-Za-z0-9_.,:/@%+?&=~-]*)", line)
            require(entry is not None, "ambiguous-service-environment-file")
            key, configured = entry.groups()
            if key in keys:
                require(key not in assigned, "ambiguous-service-dependency-environment")
                assigned.add(key)
                values[key] = configured
    return values


def check_application_dependencies(values, role, target, scope):
    require(DEPENDENCY_ENV <= values.keys(), "missing-service-dependency-configuration")
    database = urlsplit(values["DATABASE_URL"])
    redis = urlsplit(values["REDIS_URL"])
    query = parse_qsl(database.query, keep_blank_values=True, strict_parsing=True)
    names = [key.lower() for key, _ in query]
    require(database.scheme in {"postgres", "postgresql"} and database.hostname == "127.0.0.1"
            and (database.port if database.port is not None else 5432) == target["port"]
            and unquote(database.path) == "/" + target["database"] and not database.fragment
            and unquote(database.username or "") == target[f"{role}_db_role"]
            and len(names) == len(set(names))
            and not set(names) & {"host", "hostaddr", "port", "database", "dbname", "user", "service", "options"}
            and all(value == "public" for key, value in query if key.lower() == "schema"),
            "application-database-target-mismatch")
    require(redis.scheme == "redis" and redis.hostname == "127.0.0.1"
            and (redis.port if redis.port is not None else 6379) == scope["redis_port"]
            and redis.path == f'/{scope["redis_db"]}' and not redis.query and not redis.fragment
            and values["QUEUE_PREFIX"] == scope["redis_prefix"], "application-redis-target-mismatch")


def recovery_binding(mode, scope):
    if not PHASE6 or mode not in STOPPED_MODES:
        return None
    observer = postgres_target()
    target = migration_target(observer)
    for role in ("api", "worker"):
        unit = f"cloudpilot-{role}.service"
        state = unit_property(unit, "ActiveState")
        pid = unit_property(unit, "MainPID")
        invocation = unit_property(unit, "InvocationID")
        require(unit_property(unit, "NeedDaemonReload") == "no", "unapproved-unit-configuration")
        if state == "active":
            require(re.fullmatch(UID, pid), "unverified-service-process")
            values = dict(entry.decode().split("=", 1) for entry in
                          Path(f"/proc/{pid}/environ").read_bytes().split(b"\0") if entry)
            check_application_dependencies(values, role, target, scope)
        else:
            require(state in {"inactive", "failed"} and pid == "0", "unverified-service-process")
        check_application_dependencies(unit_dependency_environment(unit), role, target, scope)
        require(unit_property(unit, "MainPID") == pid and unit_property(unit, "ActiveState") == state
                and unit_property(unit, "InvocationID") == invocation,
                "service-process-changed")
    # Only target identifiers enter the digest. Credentials stay in their original inputs.
    addresses = ("127.0.0.1", target["port"], target["database"], target["database_oid"], target["system_identifier"],
                 observer["user"], target["api_db_role"], target["worker_db_role"],
                 "127.0.0.1", scope["redis_port"], scope["redis_db"], scope["redis_prefix"], scope["redis_username"])
    return hashlib.sha256(json.dumps(addresses, separators=(",", ":")).encode("ascii")).hexdigest()


def evidence_binding(mode, scope):
    if not PHASE6:
        return None
    keys = ("reference", "interval_seconds", "previous_worker_stopped", "redis_port", "redis_db", "redis_prefix",
            "redis_username", "approved_repositories", "dependency_containers", "expected_workloads",
            "retained_runtimes", "backend_transport", "isolated_retention")
    approved = {key: scope[key] for key in keys if key in scope}
    transport = approved_backend_transport(scope)
    live_transport = verify_backend_transport(transport) if transport is not None else None
    return hashlib.sha256(json.dumps((approved, recovery_binding(mode, scope), live_transport), sort_keys=True,
                                     separators=(",", ":")).encode("ascii")).hexdigest()


def stopped_previous_worker_requested(mode, scope):
    return PHASE6 and mode in {"preflight", "deploy"} and scope.get("previous_worker_stopped") is True


def verify_candidate_worker_maintenance():
    unit = "cloudpilot-worker.service"
    invocation = unit_property(unit, "InvocationID")
    require(re.fullmatch(r"[0-9a-f]{32}", invocation) and
            unit_property(unit, "WorkingDirectory") == NEW_ROOT, "candidate-maintenance-identity")
    output = run(["journalctl", "--no-pager", "-q", "-o", "cat", "-n", "250",
                  f"_SYSTEMD_UNIT={unit}", f"_SYSTEMD_INVOCATION_ID={invocation}"])
    for line in reversed(output.splitlines()):
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if isinstance(entry, dict) and entry.get("msg") == "Worker maintenance supervision state":
            require(entry.get("phase") == "maintenance" and entry.get("sealed") is True
                    and entry.get("observed") is True and entry.get("redisDenied") is False
                    and unit_property(unit, "InvocationID") == invocation
                    and unit_property(unit, "ActiveState") == "active", "candidate-worker-maintenance-unverified")
            return
    raise Refusal("candidate-worker-maintenance-unverified")


def verify_stopped_previous_worker(mode, scope):
    require(PHASE6 and (mode == "rollback" or stopped_previous_worker_requested(mode, scope)),
            "stopped-previous-worker-not-approved")
    unit = "cloudpilot-worker.service"
    expected = {
        "LoadState": "loaded", "MainPID": "0", "ControlPID": "0",
        "NeedDaemonReload": "no", "User": "cloudpilot-worker", "Group": "cloudpilot-worker",
        "WorkingDirectory": OLD_ROOT,
    }

    def check_unit():
        state = (unit_property(unit, "ActiveState"), unit_property(unit, "SubState"))
        require((state == ("inactive", "dead") and unit_property(unit, "Result") == "success")
                or (mode == "rollback" and state in {("inactive", "dead"), ("failed", "failed")}),
                "stopped-previous-worker-state")
        require(all(unit_property(unit, key) == value for key, value in expected.items()),
                "stopped-previous-worker-configuration")
        group = unit_property(unit, "ControlGroup")
        require(not group or re.fullmatch(r"/[A-Za-z0-9_.@/-]+/cloudpilot-worker\.service", group)
                and ".." not in Path(group).parts, "stopped-previous-worker-cgroup")
        for candidate in {group, "/system.slice/cloudpilot-worker.service"} - {""}:
            directory = Path("/sys/fs/cgroup") / candidate.lstrip("/")
            if directory.exists():
                require("populated 0" in (directory / "cgroup.events").read_text().splitlines(),
                        "stopped-previous-worker-cgroup")
        uid = run(["id", "-u", "cloudpilot-worker"])
        require(re.fullmatch(UID, uid) and uid not in run(["ps", "-e", "-o", "euid=", "-o", "ruid="]).split(),
                "stopped-previous-worker-process")

    check_unit()
    live_submission_barrier(mode, scope)
    check_unit()


def console_effective_flags(mode, scope):
    config = runpy.run_path(str(Path(__file__).with_name("cloudpilot-release-console-config.py")))
    api, web = config["validate"](CONSOLE_INPUTS, NEW if PHASE6 else None)
    worker = config["worker_values"](CONSOLE_INPUTS) if PHASE6 else {}
    try:
        features = runpy.run_path(str(Path(__file__).with_name("cloudpilot-release-features.py")))
        approved_features = features["activations"](CONSOLE_INPUTS, NEW)
        previous_features = approved_features
        if PHASE6:
            previous_inputs = CONSOLE_INPUTS.parent / f"release-phase6-{OLD}"
            previous_features = features["previous_activations"](previous_inputs, OLD)
    except (OSError, ValueError, KeyError):
        raise Refusal("unapproved-feature-activation") from None
    approved_database = secure_json(CONSOLE_INPUTS / "migration.json") if PHASE6 else None
    allowed = scope.get("approved_repositories")
    require(isinstance(allowed, list) and all(isinstance(item, str) and re.fullmatch(r"[a-z0-9_.-]+/[a-z0-9_.-]+", item)
                                              for item in allowed), "unapproved-repository-policy")
    snapshot = []
    pg = postgres_target()
    for role in ("api", "web", "worker"):
        unit = f"cloudpilot-{role}.service"
        state = unit_property(unit, "ActiveState")
        root = unit_property(unit, "WorkingDirectory")
        pid = unit_property(unit, "MainPID")
        invocation = unit_property(unit, "InvocationID")
        disabled = {"api": {"AWS_INVENTORY_ENABLED", "AUTO_RECOVERY_ENABLED", "MANUAL_RECOVERY_ENABLED"},
                    "web": {"PERSONA_ASSISTANT_READ_ONLY"},
                    "worker": {"AUTO_RECOVERY_ENABLED", "MANUAL_RECOVERY_ENABLED", "HEALTH_MONITORING_ENABLED", "INFRASTRUCTURE_BOOT_RECOVERY_ENABLED"}}[role]
        trusted = ({"RUNTIME_TRUSTED_LOCAL_ONLY"} if role != "web" else set())
        if role == "worker":
            trusted.add("BUILD_TRUSTED_LOCAL_ONLY")
        require(unit_property(unit, "NeedDaemonReload") == "no"
                and root in (OLD_ROOT, NEW_ROOT)
                and (
                    mode == "rollback"
                    or (mode == "resume" and (root == NEW_ROOT or (PHASE6 and root == OLD_ROOT and state in {"inactive", "failed"})))
                    or (mode == "recover-migration" and root == OLD_ROOT and state in {"inactive", "failed"})
                    or (mode in ("preflight", "deploy") and root == OLD_ROOT)
                ), "unapproved-unit-configuration")
        if state == "active":
            require(re.fullmatch(UID, pid), "unverified-service-process")
            values = dict(entry.decode().split("=", 1) for entry in
                          Path(f"/proc/{pid}/environ").read_bytes().split(b"\0") if entry)
            if root == NEW_ROOT:
                expected = {"api": api, "web": web, "worker": worker}[role]
                approved = set(config["approved_unit_overlays"](role, PHASE6))
                ops = config["unit_overlay_assignments"](
                    [path for path, _optional in unit_environment_files(unit) if path in approved], role, PHASE6)
                expected = dict(expected, **ops)
                require(all(values.get(key) == value for key, value in expected.items()), "console-process-configuration-mismatch")
        elif role == "worker" and stopped_previous_worker_requested(mode, scope):
            verify_stopped_previous_worker(mode, scope)
            values = unit_dependency_environment(
                unit, DEPENDENCY_ENV | disabled | trusted | {"BUILD_TRUSTED_REPOSITORIES"})
        else:
            require(mode in STOPPED_MODES and state in {"failed", "inactive"} and pid == "0",
                    "unverified-service-process")
            # No stopped process can submit. The runner independently compares
            # the recorded full unit fingerprints before starting rollback units.
            snapshot.append((unit, root, state, invocation, pid))
            continue
        effective_policy = previous_features if root == OLD_ROOT else approved_features
        role_features = effective_policy.get(role, {})
        require(all(values.get(flag, "false" if flag == "INFRASTRUCTURE_BOOT_RECOVERY_ENABLED" else None) == role_features.get(flag, "false") for flag in disabled),
                "unsafe-effective-feature-policy")
        if role != "web":
            require(all(values.get(flag) == "true" for flag in trusted)
                    and "BUILD_TRUSTED_REPOSITORIES" in values, "untrusted-execution-enabled")
            seen = set(filter(None, (name.strip().lower() for name in values.get("BUILD_TRUSTED_REPOSITORIES", "").split(","))))
            require(seen == set(allowed), "unapproved-repository-policy")
            database = urlsplit(values.get("DATABASE_URL", ""))
            redis = urlsplit(values.get("REDIS_URL", ""))
            require(database.scheme in {"postgres", "postgresql"} and database.hostname == "127.0.0.1"
                    and (database.port or 5432, database.path) == (int(pg["port"]), "/" + pg["dbname"])
                    and redis.scheme == "redis" and redis.hostname == "127.0.0.1"
                    and (redis.port or 6379, redis.path) == (scope["redis_port"], "/" + str(scope["redis_db"]))
                    and values.get("QUEUE_PREFIX") == scope["redis_prefix"], "unapproved-process-dependency-scope")
            if approved_database is not None:
                require(database.username == approved_database[f"{role}_db_role"], "unapproved-database-service-role")
        require(unit_property(unit, "MainPID") == pid and unit_property(unit, "InvocationID") == invocation,
                "service-process-changed")
        snapshot.append((unit, root, state, invocation, pid))
    return tuple(snapshot)


def collect(mode, gate, write):
    require(mode != "resume" or CONSOLE, "resume-requires-console")
    require(mode != "recover-migration" or PHASE6, "migration-recovery-requires-phase6")
    require(os.geteuid() == 0, "root-required")
    if CONSOLE and gate in ("dependency-health", "metadata-firewall", "effective-flags"):
        identity = scope_identity()
        scope = load_scope(identity, mode, "dependency-health")
        binding = evidence_binding(mode, scope)

        def metadata_firewall():
            snapshot = console_firewall(mode, scope)
            if PHASE6 and mode == "preflight" and "isolated_retention" in scope:
                counts = database_counts(scope)
                observe_isolated_retention(scope)
                return snapshot, counts
            return snapshot

        observer = {"dependency-health": lambda: console_dependency_health(scope),
                    "metadata-firewall": metadata_firewall,
                    "effective-flags": lambda: console_effective_flags(mode, scope)}[gate]
        first = observer()
        require(first == observer() and scope_identity() == identity and secure_json(scope_path()) == scope
                and evidence_binding(mode, scope) == binding,
                "observation-scope-changed")
        if write:
            publish(evidence_directory(), evidence(gate, mode, identity, scope["reference"], int(time.time()), binding),
                    identity, binding)
        return {"gate": gate, "verdict": "pass", "published": write}
    diagnostic = {"metadata-firewall": firewall_check, "identity-permissions": identity_check,
                  "dependency-health": dependency_check}.get(gate)
    if diagnostic:
        diagnostic()
    require(gate in DRAIN, "authoritative-observer-unavailable")
    require(mode != "preflight", "drain-requires-deploy-or-rollback")
    identity = scope_identity()
    scope = load_scope(identity, mode, gate)
    binding = evidence_binding(mode, scope)
    observed_at, second = observe_drain(gate, scope)
    require(scope_identity() == identity and load_scope(identity, mode, gate) == scope
            and evidence_binding(mode, scope) == binding,
            "observation-scope-changed")
    if write:
        publish(evidence_directory(), evidence(gate, mode, identity, scope["reference"], observed_at, binding),
                identity, binding)
    return {"gate": gate, "verdict": "pass", "counts": second, "published": write}


def observe_drain(gate, scope):
    def database_and_dispatch(selected):
        counts = {**database_counts(selected), **require_dispatch_settled()}
        if PHASE6 and "isolated_retention" in selected:
            observe_isolated_retention(selected)
        return counts

    observer = {"queue-drain": queue_counts, "database-outbox-drain": database_and_dispatch,
                "recovery-drain": recovery_counts}[gate]
    first = observer(scope)
    if gate == "queue-drain":
        require(all(count == 0 for count in first.values()), "queue-not-drained")
    time.sleep(scope["interval_seconds"])
    observed_at = int(time.time())
    second = observer(scope)
    require(first == second, "unstable-drain-observation")
    return observed_at, second


TRANSPORT_KEYS = {"topology", "unit", "listen", "local_port", "destination", "remote_listen",
                  "remote_port", "identity_file", "known_hosts", "host_key_sha256", "upstream_port"}
TUNNEL_OPTIONS = {"IdentitiesOnly=yes", "BatchMode=yes", "StrictHostKeyChecking=yes",
                  "GlobalKnownHostsFile=/dev/null", "HostKeyAlgorithms=ssh-ed25519",
                  "ExitOnForwardFailure=yes", "ConnectTimeout=10",
                  "ServerAliveInterval=15", "ServerAliveCountMax=3"}


def approved_backend_transport(scope):
    """Return the approved backend transport, or None for the direct private topology."""
    transport = scope.get("backend_transport")
    if transport is None:
        return None

    def invalid():
        raise Refusal("invalid-backend-transport")

    require(isinstance(transport, dict) and set(transport) == TRANSPORT_KEYS, "invalid-backend-transport")
    require(transport["topology"] == "ssh-tunnel", "unsupported-backend-transport-topology")
    require(isinstance(transport["unit"], str)
            and re.fullmatch(r"cloudpilot-[a-z0-9][a-z0-9-]*\.service", transport["unit"]),
            "invalid-backend-transport")
    for key in ("listen", "remote_listen"):
        try:
            address = ipaddress.ip_address(transport[key])
        except ValueError:
            invalid()
        require(address.version == 4 and address.is_loopback, "invalid-backend-transport")
    for key in ("local_port", "remote_port", "upstream_port"):
        require(type(transport[key]) is int and 1 <= transport[key] <= 65535, "invalid-backend-transport")
    user, _, host = transport["destination"].partition("@") if isinstance(
        transport["destination"], str) else ("", "", "")
    try:
        remote = ipaddress.ip_address(host)
    except ValueError:
        invalid()
    require(remote.version == 4 and re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", user),
            "invalid-backend-transport")
    for key in ("identity_file", "known_hosts"):
        path = transport[key]
        require(isinstance(path, str) and re.fullmatch(r"/[A-Za-z0-9_./-]+", path)
                and ".." not in path.split("/"), "invalid-backend-transport")
    require(isinstance(transport["host_key_sha256"], str)
            and re.fullmatch(r"SHA256:[A-Za-z0-9+/]{43}", transport["host_key_sha256"]),
            "invalid-backend-transport")
    return transport


def ssh_host_key_fingerprint(key_type, key_data):
    require(key_type == "ssh-ed25519", "backend-tunnel-host-key")
    try:
        blob = base64.b64decode(key_data, validate=True)
    except ValueError:
        raise Refusal("backend-tunnel-host-key") from None
    return "SHA256:" + base64.b64encode(hashlib.sha256(blob).digest()).decode("ascii").rstrip("=")


def verify_backend_transport(transport):
    """Verify the approved SSH forwarding path and return its live identity.

    Binds the approved loopback target to the supervised tunnel unit, the
    pinned remote host key, the forwarding process arguments, the identity
    and known-hosts files, and sole ownership of the loopback listener.
    """
    unit = transport["unit"]
    require(unit_property(unit, "LoadState") == "loaded"
            and unit_property(unit, "ActiveState") == "active"
            and unit_property(unit, "SubState") == "running", "backend-tunnel-inactive")
    require(unit_property(unit, "FragmentPath") == f"/etc/systemd/system/{unit}",
            "backend-tunnel-unit-path")
    service_user = unit_property(unit, "User")
    require(isinstance(service_user, str) and re.fullmatch(r"[a-z_][a-z0-9_-]*", service_user),
            "backend-tunnel-identity")
    service_uid = run(["id", "-u", service_user])
    require(re.fullmatch(UID, service_uid), "backend-tunnel-identity")
    pid = unit_property(unit, "MainPID")
    require(re.fullmatch(UID, pid) and int(pid) > 1, "backend-tunnel-process")
    argv = [part.decode("utf-8") for part in
            Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0") if part]
    require(len(argv) > 1 and argv[0].startswith("/") and ".." not in argv[0].split("/")
            and Path(argv[0]).name == "ssh", "backend-tunnel-process")
    options, forwards, positional = [], [], []
    identity_arg = None
    clusters = ""
    index = 1
    while index < len(argv):
        token = argv[index]
        if token == "-o" and index + 1 < len(argv):
            options.append(argv[index + 1])
            index += 2
            continue
        if token == "-i" and index + 1 < len(argv):
            require(identity_arg is None, "backend-tunnel-arguments")
            identity_arg = argv[index + 1]
            index += 2
            continue
        if token == "-L" and index + 1 < len(argv):
            forwards.append(argv[index + 1])
            index += 2
            continue
        if re.fullmatch(r"-[A-Za-z]+", token):
            require(not set(token[1:]) & set("LRDW"), "backend-tunnel-arguments")
            clusters += token[1:]
            index += 1
            continue
        require(not token.startswith("-"), "backend-tunnel-arguments")
        positional.append(token)
        index += 1
    require("N" in clusters and "T" in clusters, "backend-tunnel-arguments")
    expected_options = TUNNEL_OPTIONS | {f"UserKnownHostsFile={transport['known_hosts']}"}
    require(len(options) == len(expected_options) and set(options) == expected_options,
            "backend-tunnel-arguments")
    require(forwards == [f"{transport['listen']}:{transport['local_port']}:"
                         f"{transport['remote_listen']}:{transport['remote_port']}"],
            "backend-tunnel-forwarding")
    require(identity_arg == transport["identity_file"], "backend-tunnel-identity-file")
    require(positional == [transport["destination"]], "backend-tunnel-destination")

    identity_info = os.lstat(transport["identity_file"])
    require(stat.S_ISREG(identity_info.st_mode) and identity_info.st_uid == int(service_uid)
            and stat.S_IMODE(identity_info.st_mode) & 0o077 == 0, "backend-tunnel-identity-file")

    with os.fdopen(os.open(transport["known_hosts"], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK),
                   "rb") as file:
        hosts_info = os.fstat(file.fileno())
        require(stat.S_ISREG(hosts_info.st_mode) and hosts_info.st_uid == int(service_uid)
                and stat.S_IMODE(hosts_info.st_mode) & 0o077 == 0, "backend-tunnel-known-hosts")
        raw = file.read(4097)
    require(len(raw) <= 4096, "backend-tunnel-known-hosts")
    lines = [line for line in raw.decode("ascii").splitlines()
             if line.strip() and not line.lstrip().startswith("#")]
    require(len(lines) == 1, "backend-tunnel-known-hosts")
    fields = lines[0].split()
    require(len(fields) == 3 and fields[0] == transport["destination"].partition("@")[2]
            and ssh_host_key_fingerprint(fields[1], fields[2]) == transport["host_key_sha256"],
            "backend-tunnel-host-key")

    listing = run(["ss", "-H", "-ltnp"])
    port = transport["local_port"]
    matches = []
    for line in listing.splitlines():
        fields = line.split()
        if len(fields) < 5 or fields[0] != "LISTEN":
            continue
        address = re.fullmatch(r"(.+):(\d+)", fields[3])
        if not address or int(address.group(2)) != port:
            continue
        owner = re.search(r'users:\(\("([^"]+)",pid=(\d+)', line)
        matches.append((address.group(1), owner.group(1) if owner else "",
                        owner.group(2) if owner else ""))
    require(len(matches) == 1, "backend-tunnel-listener")
    listen, name, owner = matches[0]
    require(listen == transport["listen"] and name == "ssh" and owner == pid,
            "backend-tunnel-listener")
    invocation = unit_property(unit, "InvocationID")
    require(re.fullmatch(r"[0-9a-f]{32}", invocation) and int(invocation, 16),
            "backend-tunnel-process")
    require(unit_property(unit, "MainPID") == pid, "backend-tunnel-process")
    return {"invocation": invocation}


def verify_retention_worker(policy, transport):
    expected = {
        "RUNTIME_EXECUTOR": "isolated", "ISOLATED_BACKEND_ID": policy["backend_id"],
        "ISOLATED_RUNTIME_HOST": policy["bind_address"], "RUNTIME_NETWORK_PREFIX": policy["network_prefix"],
        "ISOLATED_RUNTIME_PORT_MIN": str(policy["port_min"]), "ISOLATED_RUNTIME_PORT_MAX": str(policy["port_max"]),
        "ISOLATED_RUNTIME_BACKEND_URL": f"http://{transport['listen']}:{transport['local_port']}",
    }
    defaults = {"RUNTIME_NETWORK_PREFIX": "cloudpilot", "ISOLATED_RUNTIME_PORT_MIN": "20000",
                "ISOLATED_RUNTIME_PORT_MAX": "60999"}
    unit = "cloudpilot-worker.service"
    state, pid, invocation = (unit_property(unit, key) for key in ("ActiveState", "MainPID", "InvocationID"))
    require(unit_property(unit, "NeedDaemonReload") == "no", "unapproved-unit-configuration")
    configured = unit_dependency_environment(unit, set(expected))
    require({**defaults, **configured} == expected, "isolated-retention-worker-policy-mismatch")
    if state == "active":
        require(matches(pid, UID), "unverified-service-process")
        values = dict(entry.decode().split("=", 1) for entry in
                      Path(f"/proc/{pid}/environ").read_bytes().split(b"\0") if entry)
        require(all(values.get(key, defaults.get(key)) == value for key, value in expected.items()),
                "isolated-retention-worker-policy-mismatch")
    else:
        require(state in {"inactive", "failed"} and pid == "0", "unverified-service-process")
    require((state, pid, invocation) == tuple(unit_property(unit, key)
            for key in ("ActiveState", "MainPID", "InvocationID")), "service-process-changed")


def fetch_retained_backend(transport):
    credential = secure_json(Path("/etc/cloudpilot/release-backend-observer.json"))
    require(set(credential) == {"token"} and matches(credential["token"], r"[A-Za-z0-9_-]{32,128}"),
            "invalid-backend-observer-credential")
    connection = http.client.HTTPConnection(transport["listen"], transport["local_port"], timeout=5)
    try:
        connection.request("GET", "/v1/release/running-runtimes",
                           headers={"Authorization": "Bearer " + credential["token"], "Cache-Control": "no-cache"})
        with connection.getresponse() as response:
            require(response.status not in {401, 403}, "backend-observer-authentication-failed")
            require(response.status == 200, "backend-runtime-observation-unavailable")
            raw = response.read(65537)
            require(len(raw) <= 65536, "oversized-backend-runtime-observation")
        return json.loads(raw, object_pairs_hook=unique_dict)
    except (OSError, http.client.HTTPException, ValueError):
        raise Refusal("backend-runtime-observation-unavailable") from None
    finally:
        connection.close()


def verify_retained_backend(document, policy):
    expected = []
    for item in sorted(policy["runtimes"], key=lambda item: item["runtime_id"]):
        row = {key: value for key, value in item.items() if key not in {"host_port", "container_port", "health_path"}}
        row.update(attempt=str(item["attempt"]), network_name=f"{policy['network_prefix']}-net-{item['project_id']}",
                   ports={f"{item['container_port']}/tcp": [
                       {"HostIp": policy["bind_address"], "HostPort": str(item["host_port"])}]})
        expected.append(row)
    require(isinstance(document, dict) and isinstance(document.get("runtimes"), list)
            and all(isinstance(row, dict) and matches(row.get("runtime_id"), UUID) for row in document["runtimes"]),
            "invalid-backend-runtime-observation")
    observed = dict(document, runtimes=sorted(document["runtimes"], key=lambda item: item["runtime_id"]))
    approved = {"backend_id": policy["backend_id"], "bind_address": policy["bind_address"],
                "network_prefix": policy["network_prefix"], "runtimes": expected}
    # Compare JSON encodings to keep booleans and integral floats distinct from integers.
    require(json.dumps(observed, sort_keys=True) == json.dumps(approved, sort_keys=True),
            "unapproved-backend-runtime-observation")


def aws_network_read(policy, operation, *arguments):
    credentials = Path("/etc/cloudpilot/release-network.aws-credentials")
    verify_private_file(credentials.lstat())
    environment = {"AWS_SHARED_CREDENTIALS_FILE": str(credentials), "AWS_CONFIG_FILE": "/dev/null",
                   "AWS_EC2_METADATA_DISABLED": "true", "AWS_MAX_ATTEMPTS": "1"}
    output = run(["/usr/local/bin/aws", "--region", policy["network"]["region"], "--output", "json",
                  "--no-cli-pager", "--cli-connect-timeout", "3", "--cli-read-timeout", "5", "ec2",
                  operation, *arguments], extra_env=environment, deadline=12)
    return json.loads(output, object_pairs_hook=unique_dict)


def verify_isolated_security_groups(policy):
    pins = policy["network"]
    backend, control, source = (pins[key] for key in ("backend_instance", "control_instance", "control_sg"))
    interfaces = aws_network_read(policy, "describe-network-interfaces", "--include-managed-resources", "--filters",
                                  f"Name=attachment.instance-id,Values={backend}")
    sources = aws_network_read(policy, "describe-network-interfaces", "--include-managed-resources",
                              "--filters", f"Name=group-id,Values={source}")
    require(len(interfaces["NetworkInterfaces"]) == len(sources["NetworkInterfaces"]) == 1,
            "unapproved-isolated-network-interfaces")
    backend_eni, = interfaces["NetworkInterfaces"]
    control_eni, = sources["NetworkInterfaces"]
    for interface, instance, address in ((backend_eni, backend, policy["bind_address"]),
                                          (control_eni, control, pins["control_address"])):
        attachment = interface["Attachment"]
        require(attachment["InstanceId"] == instance and attachment["Status"] == "attached"
                and interface["VpcId"] == pins["vpc_id"] and interface["PrivateIpAddress"] == address
                and interface["Status"] == "in-use", "unapproved-isolated-network-interfaces")
    groups = {entry["GroupId"] for entry in backend_eni["Groups"]}
    owner = control_eni["OwnerId"]
    require(matches(owner, r"[0-9]{12}") and backend_eni["OwnerId"] == owner
            and groups and all(matches(group, r"sg-[a-f0-9]{8}(?:[a-f0-9]{9})?") for group in groups)
            and source in {entry["GroupId"] for entry in control_eni["Groups"]}, "unapproved-isolated-security-groups")
    result = aws_network_read(policy, "describe-security-group-rules", "--filters",
                              "Name=group-id,Values=" + ",".join(sorted(groups)))
    seen, intervals = set(), []
    for rule in result["SecurityGroupRules"]:
        group = rule["GroupId"]
        require(group in groups and rule["GroupOwnerId"] == owner and type(rule["IsEgress"]) is bool,
                "unapproved-isolated-security-groups")
        seen.add(group)
        if rule["IsEgress"]:
            continue
        reference = rule.get("ReferencedGroupInfo")
        origins = set(rule) & {"CidrIpv4", "CidrIpv6", "PrefixListId", "ReferencedGroupInfo"}
        require((origins == {"ReferencedGroupInfo"} and reference.get("GroupId") == source
                 and reference.get("UserId") == owner and reference.get("VpcId", pins["vpc_id"]) == pins["vpc_id"]
                 and "VpcPeeringConnectionId" not in reference)
                or (origins == {"CidrIpv4"} and rule["CidrIpv4"] == pins["control_address"] + "/32"),
                "unapproved-isolated-ingress-source")
        start, end = rule.get("FromPort"), rule.get("ToPort")
        require(rule.get("IpProtocol") == "tcp" and type(start) is int and type(end) is int
                and 1 <= start <= end <= 65535, "unapproved-isolated-ingress-protocol")
        intervals.append((start, end))
    require(seen == groups, "unverified-isolated-security-groups")
    for item in policy["runtimes"]:
        require(any(start <= item["host_port"] <= end for start, end in intervals),
                "isolated-runtime-port-not-authorized")


def verify_isolated_firewall(policy, transport):
    key = Path("/etc/cloudpilot/release-firewall-observer")
    hosts = Path("/etc/cloudpilot/release-firewall-known-hosts")
    verify_private_file(key.lstat())
    with os.fdopen(os.open(hosts, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
        verify_private_file(os.fstat(file.fileno()))
        raw = file.read(4097)
    require(len(raw) <= 4096, "backend-firewall-host-key")
    fields = raw.decode("ascii").split()
    require(len(fields) == 3 and fields[0] == policy["bind_address"]
            and ssh_host_key_fingerprint(fields[1], fields[2]) == transport["host_key_sha256"],
            "backend-firewall-host-key")
    # Reuse the approved host identity with a separate key restricted to the snapshot command.
    options = ["-o", f"UserKnownHostsFile={hosts}"]
    for option in sorted(TUNNEL_OPTIONS - {"ExitOnForwardFailure=yes"}):
        options.extend(("-o", option))
    output = run(["ssh", "-F", "/dev/null", "-T", *options, "-i", str(key),
                  "cloudpilot-firewall@" + policy["bind_address"], "cloudpilot-firewall-snapshot"], deadline=10)
    require(output == policy["network"]["firewall_sha256"], "isolated-host-firewall-policy-changed")


def probe_retained_runtime(policy, item):
    connection = http.client.HTTPConnection(policy["bind_address"], item["host_port"], timeout=4,
                                            source_address=(policy["network"]["control_address"], 0))
    try:
        connection.request("GET", item["health_path"])
        with connection.getresponse() as response:
            require(response.status == 200, "retained-runtime-health-failed")
    except (OSError, http.client.HTTPException):
        raise Refusal("retained-runtime-health-unavailable") from None
    finally:
        connection.close()


def observe_isolated_retention(scope):
    _, policy = approved_retention(scope)
    transport = approved_backend_transport(scope)
    verify_retention_worker(policy, transport)
    transport_identity = verify_backend_transport(transport)
    verify_retained_backend(fetch_retained_backend(transport), policy)
    with ThreadPoolExecutor(max_workers=max(3, len(policy["runtimes"]) + 2)) as observers:
        checks = [observers.submit(verify_isolated_security_groups, policy),
                  observers.submit(verify_isolated_firewall, policy, transport)]
        checks.extend(observers.submit(probe_retained_runtime, policy, item) for item in policy["runtimes"])
        for check in checks:
            check.result()
    verify_retention_worker(policy, transport)
    require(verify_backend_transport(transport) == transport_identity, "backend-tunnel-changed")


def probe_isolated_dispatch(backend_url):
    curl = ["curl", "-q", "--noproxy", "*", "--silent", "--show-error", "--max-time", "4",
            "--write-out", "%{http_code}"]
    for method, path in (("POST", "/v1/builds"), ("PUT", "/v1/networks/submission-barrier-probe"),
                         ("DELETE", "/v1/images/submission-barrier-probe")):
        result = run([*curl, "-X", method, backend_url + path])
        require(result == "cloudpilot isolated dispatch sealed\n503", "isolated-dispatch-unsealed")


def isolated_upstream_unreachable(host, port):
    try:
        with socket.create_connection((host, port), timeout=2):
            raise Refusal("isolated-dispatch-upstream-reachable")
    except (ConnectionRefusedError, TimeoutError):
        pass


def rehearsal_backend_barrier(scope, transport):
    """Disposable rehearsal coverage for the approved backend transport path."""
    unit = "cloudpilot-worker.service"
    configured = unit_dependency_environment(
        unit, DEPENDENCY_ENV | {"BUILD_EXECUTOR", "RUNTIME_EXECUTOR",
                                "ISOLATED_BUILD_BACKEND_URL", "ISOLATED_RUNTIME_BACKEND_URL"})
    check_application_dependencies(configured, "worker", migration_target(postgres_target()), scope)
    require(configured.get("BUILD_EXECUTOR") == configured.get("RUNTIME_EXECUTOR") == "isolated"
            and configured.get("ISOLATED_BUILD_BACKEND_URL") == configured.get("ISOLATED_RUNTIME_BACKEND_URL"),
            "submission-worker-executor-mismatch")
    backend_url = configured.get("ISOLATED_RUNTIME_BACKEND_URL", "").rstrip("/")
    require(backend_url == f"http://{transport['listen']}:{transport['local_port']}",
            "unverified-submission-backend-target")
    verify_backend_transport(transport)
    probe_isolated_dispatch(backend_url)
    isolated_upstream_unreachable(transport["destination"].partition("@")[2], transport["upstream_port"])


def live_submission_barrier(mode, scope):
    """Observe the independent enforcement points while retaining operator attestation."""
    if not PHASE6:
        return
    transport = approved_backend_transport(scope)
    if rehearsal_run_id() is not None:
        if transport is not None:
            rehearsal_backend_barrier(scope, transport)
        return
    target = migration_target(postgres_target())
    roles = {"api": "cloudpilot_api", "worker": "cloudpilot_worker"}
    require(all(target[f"{role}_db_role"] == name for role, name in roles.items()),
            "submission-database-role-mismatch")
    sql = Path(__file__).with_name("submission-database-check.sql").read_text(encoding="ascii")
    counts = postgres(sql)
    epoch = counts.get("admission_epoch")
    require(type(epoch) is int and epoch >= target["admission_epoch"]
            and (mode == "rollback" or epoch == target["admission_epoch"])
            and counts == {"admission_epoch": epoch, "isolated_app_roles": 2, "enabled_guards": 16},
            "database-submission-fence-unverified")

    tool = Path(__file__).with_name("cloudpilot-submission-redis.py")
    profile = SUBMISSION_REDIS_PROFILE
    redis_tool = runpy.run_path(str(tool))
    config, redis_target = redis_tool["load_config"](profile)
    require(redis_target[:2] == ("127.0.0.1", scope["redis_port"])
            and config["queue_prefix"] == scope["redis_prefix"] and config["observer"] == scope["redis_username"],
            "redis-submission-target-mismatch")
    run(["python3", "-I", str(tool), "check", "sealed", str(profile)], deadline=25)

    backend_keys = {"BUILD_EXECUTOR", "RUNTIME_EXECUTOR", "ISOLATED_BUILD_BACKEND_URL",
                    "ISOLATED_RUNTIME_BACKEND_URL"}
    backend_url = None
    docker_gid = run(["getent", "-s", "files", "group", "docker"]).split(":")[2]
    for role in roles:
        unit = f"cloudpilot-{role}.service"
        keys = DEPENDENCY_ENV | (backend_keys if role == "worker" else set())
        configured = unit_dependency_environment(unit, keys)
        check_application_dependencies(configured, role, target, scope)
        require(urlsplit(configured["REDIS_URL"]).username == f"cloudpilot-{role}",
                "submission-redis-role-mismatch")
        pid = unit_property(unit, "MainPID")
        if pid != "0":
            require(re.fullmatch(UID, pid), "unverified-submission-process")
            values = dict(entry.decode().split("=", 1) for entry in
                          Path(f"/proc/{pid}/environ").read_bytes().split(b"\0") if entry)
            require(all(values.get(key) == configured.get(key) for key in keys),
                    "submission-process-configuration-mismatch")
            if role == "worker":
                groups = next(line.split()[1:] for line in
                              Path(f"/proc/{pid}/status").read_text().splitlines() if line.startswith("Groups:"))
                require(docker_gid not in groups, "worker-has-docker-group")
            require(unit_property(unit, "MainPID") == pid, "submission-process-changed")
        if role == "worker":
            run(["runuser", "-u", "cloudpilot-worker", "--", "test", "!", "-w", "/run/docker.sock"])
            require(configured.get("BUILD_EXECUTOR") == configured.get("RUNTIME_EXECUTOR") == "isolated"
                    and configured.get("ISOLATED_BUILD_BACKEND_URL") == configured.get("ISOLATED_RUNTIME_BACKEND_URL"),
                    "submission-worker-executor-mismatch")
            backend_url = configured.get("ISOLATED_RUNTIME_BACKEND_URL", "").rstrip("/")
            if transport is None:
                require(re.fullmatch(r"http://172\.31\.14\.213:[0-9]{1,5}", backend_url),
                        "unverified-submission-backend-target")
            else:
                require(backend_url == f"http://{transport['listen']}:{transport['local_port']}",
                        "unverified-submission-backend-target")
                verify_backend_transport(transport)

    curl = ["curl", "-q", "--noproxy", "*", "--silent", "--show-error", "--max-time", "4", "--write-out", "%{http_code}"]
    ingress = run([*curl, "--resolve", "getcloudpilot.in:443:127.0.0.1",
                   "-X", "POST", "https://getcloudpilot.in/api/v1/submission-barrier-probe"])
    require(ingress == "cloudpilot submission ingress sealed\n503", "submission-ingress-unsealed")
    probe_isolated_dispatch(backend_url)
    if transport is None:
        isolated_upstream_unreachable("172.31.14.213", 18090)
    else:
        isolated_upstream_unreachable(transport["destination"].partition("@")[2], transport["upstream_port"])


def confirm_attestation(gate, reference):
    token = f"approve {gate} {reference}"
    print(f"Confirm the independently reviewed evidence for this pinned gate.\n"
          f"Type {token} within 300 seconds: ", file=sys.stderr, end="", flush=True)
    require(select.select([sys.stdin], [], [], 300)[0] and input() == token,
            "operator-attestation-not-confirmed")


def attest(mode, gate):
    require(mode != "recover-migration" or PHASE6, "migration-recovery-requires-phase6")
    require(CONSOLE and os.geteuid() == 0 and sys.stdin.isatty()
            and gate in {"release-provenance", "identity-permissions", "submission-barrier"}
            and (gate != "submission-barrier" or mode != "preflight"), "operator-attestation-not-allowed")
    identity = scope_identity()
    scope = load_scope(identity, mode, gate)
    binding = evidence_binding(mode, scope)
    if gate == "submission-barrier":
        live_submission_barrier(mode, scope)
    confirm_attestation(gate, scope["reference"])
    require(scope_identity() == identity and load_scope(identity, mode, gate) == scope
            and evidence_binding(mode, scope) == binding,
            "observation-scope-changed")
    if gate == "submission-barrier":
        live_submission_barrier(mode, scope)
    record = evidence(gate, mode, identity, scope["reference"], int(time.time()), binding)
    record["source"] = "operator-attestation"
    publish(evidence_directory(), record, identity, binding)
    return {"gate": gate, "verdict": "pass", "published": True, "source": "operator-attestation"}


def refresh_cutover_drain(mode, expected):
    require(PHASE6 and mode != "preflight" and os.geteuid() == 0 and sys.stdin.isatty(),
            "cutover-refresh-requires-operator-terminal")
    reference, binding, docker_id, firewall_id = expected
    identity = scope_identity()
    require(identity["docker_invocation"] == docker_id and identity["firewall_invocation"] == firewall_id,
            "cutover-dependency-invocation-changed")
    scope = load_scope(identity, mode, "submission-barrier")
    require(scope["reference"] == reference and evidence_binding(mode, scope) == binding,
            "cutover-approved-scope-changed")

    def verify_scope():
        require(scope_identity() == identity and load_scope(identity, mode, "submission-barrier") == scope
                and evidence_binding(mode, scope) == binding, "observation-scope-changed")

    live_submission_barrier(mode, scope)
    confirm_attestation("submission-barrier", reference)
    verify_scope()
    for gate in DRAIN:
        require(load_scope(identity, mode, gate) == scope, "observation-scope-changed")
    with ThreadPoolExecutor(max_workers=len(DRAIN)) as observers:
        observations = {gate: observers.submit(observe_drain, gate, scope) for gate in DRAIN}
        timestamps = {}
        for gate, observation in observations.items():
            try:
                timestamps[gate], _ = observation.result()
            except Refusal as error:
                raise Refusal(f"{gate}: {error}") from None

    live_submission_barrier(mode, scope)
    timestamps["submission-barrier"] = int(time.time())
    verify_scope()
    records = [evidence(gate, mode, identity, reference, timestamps[gate], binding) for gate in SHORT_LIVED]
    records[0]["source"] = "operator-attestation"
    now = time.time()
    for record in records:
        validate_record(record, record["gate"], mode, identity, now, binding)
    for record in records:
        publish(evidence_directory(), record, identity, binding)
    return {"gate": "cutover-drain", "verdict": "pass", "published": True}


def recovery_scope(mode):
    require(PHASE6 and mode in MODES and os.geteuid() == 0, "invalid-recovery-scope-query")
    identity = scope_identity()
    scope = load_scope(identity, mode, "dependency-health")
    binding = evidence_binding(mode, scope)
    postgres("")  # Validate the configured observer's actual primary and database, even for stored evidence.
    require(scope_identity() == identity and load_scope(identity, mode, "dependency-health") == scope
            and evidence_binding(mode, scope) == binding, "observation-scope-changed")
    return scope["reference"], binding


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=MODES)
    parser.add_argument("gate", choices=(*GATES, "refresh-cutover-drain", "recovery-scope", "check-submission-barrier",
                                         "check-stopped-previous-worker", "check-candidate-worker-maintenance",
                                         "check-retained-runtimes"))
    write = parser.add_mutually_exclusive_group()
    write.add_argument("--publish", action="store_true")
    write.add_argument("--attest", action="store_true")
    profile = parser.add_mutually_exclusive_group()
    profile.add_argument("--console", action="store_true")
    profile.add_argument("--phase6", metavar="COMMIT")
    parser.add_argument("--cutover-scope", nargs=4, metavar=("REFERENCE", "BINDING", "DOCKER_ID", "FIREWALL_ID"))
    args = parser.parse_args()
    try:
        if args.phase6:
            select_phase6(args.phase6)
        elif args.console:
            select_console()
        if args.gate == "refresh-cutover-drain":
            require(args.cutover_scope and not args.publish and not args.attest, "invalid-cutover-refresh")
            print(json.dumps(refresh_cutover_drain(args.mode, args.cutover_scope), sort_keys=True))
            return 0
        require(args.cutover_scope is None, "invalid-cutover-refresh")
        if args.gate == "recovery-scope":
            require(not args.publish and not args.attest, "invalid-recovery-scope-query")
            print(*recovery_scope(args.mode))
            return 0
        if args.gate == "check-retained-runtimes":
            require(PHASE6 and os.geteuid() == 0 and not args.publish and not args.attest,
                    "invalid-retained-runtime-check")
            identity = scope_identity()
            scope = load_scope(identity, args.mode, "database-outbox-drain")
            binding = evidence_binding(args.mode, scope)
            first = database_counts(scope)
            if "isolated_retention" in scope:
                observe_isolated_retention(scope)
            require(first == database_counts(scope) and scope_identity() == identity
                    and load_scope(identity, args.mode, "database-outbox-drain") == scope
                    and evidence_binding(args.mode, scope) == binding, "observation-scope-changed")
            print("Retained workload check passed")
            return 0
        if args.gate == "check-submission-barrier":
            require(PHASE6 and os.geteuid() == 0 and args.mode != "preflight"
                    and not args.publish and not args.attest, "invalid-submission-barrier-check")
            identity = scope_identity()
            live_submission_barrier(args.mode, load_scope(identity, args.mode, "submission-barrier"))
            print("Submission barrier check passed")
            return 0
        if args.gate == "check-stopped-previous-worker":
            require(PHASE6 and os.geteuid() == 0 and not args.publish and not args.attest,
                    "invalid-stopped-previous-worker-check")
            identity = scope_identity()
            scope = load_scope(identity, args.mode, "submission-barrier")
            verify_stopped_previous_worker(args.mode, scope)
            require(scope_identity() == identity and load_scope(identity, args.mode, "submission-barrier") == scope,
                    "observation-scope-changed")
            print("Stopped previous worker verified")
            return 0
        if args.gate == "check-candidate-worker-maintenance":
            require(PHASE6 and os.geteuid() == 0 and args.mode in {"deploy", "resume"}
                    and not args.publish and not args.attest, "invalid-candidate-worker-maintenance-check")
            verify_candidate_worker_maintenance()
            return 0
        result = attest(args.mode, args.gate) if args.attest else collect(args.mode, args.gate, args.publish)
    except Refusal as error:
        print(json.dumps({"gate": args.gate, "verdict": "no-go", "reason": str(error)}))
        return 1
    except (OSError, ValueError, KeyError, TypeError, AttributeError, IndexError, EOFError, configparser.Error):
        print(json.dumps({"gate": args.gate, "verdict": "no-go", "reason": "invalid-or-unavailable-observation"}))
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
