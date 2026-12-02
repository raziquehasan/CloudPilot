#!/usr/bin/env python3
"""Read-only CloudPilot release evidence collectors for an approved Linux host."""
import argparse
import configparser
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
import time

OLD = "b41e226c7605e6431f2116c01ad250b690537789"
NEW = "0a4afa180bb5a4481548b619606fac031800b4b0"
DIRECTORY = Path("/var/lib/cloudpilot-release-evidence-0a4afa1")
SCOPE = Path("/etc/cloudpilot/release-0a4afa1-observers.json")
PG_SERVICE = Path("/etc/cloudpilot/release-0a4afa1-observer.pg_service.conf")
PG_PASS = Path("/etc/cloudpilot/release-0a4afa1-observer.pgpass")
MODES = ("preflight", "deploy", "rollback")
DRAIN = ("queue-drain", "database-outbox-drain", "recovery-drain")
GATES = (
    "release-provenance", "effective-flags", "identity-permissions",
    "dependency-health", "metadata-firewall", "submission-barrier", *DRAIN,
)
REFER = r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}"
UID = r"[1-9][0-9]*"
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
RECOVERY_TABLE = "deployment_recovery_attempts"
ENVIRONMENT = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"}


class Refusal(Exception):
    """Messages are fixed stage names and contain no observer output."""


def require(condition, stage):
    if not condition:
        raise Refusal(stage)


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


def evidence(gate, mode, identity, reference, observed_at):
    return dict(gate=gate, mode=mode, old_sha=OLD, new_sha=NEW, **identity,
                observed_at=observed_at, verdict="pass", source="observer", reference=reference)


def validate_record(record, gate, mode, identity, now):
    reference = record.get("reference")
    require(isinstance(reference, str) and re.fullmatch(REFER, reference), "invalid-reference")
    timestamp = record.get("observed_at")
    require(type(timestamp) is int and 0 <= now - timestamp <= (120 if gate in DRAIN else 900),
            "stale-evidence")
    expected = evidence(gate, mode, identity, reference, timestamp)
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


def publish(path, record, identity):
    gate, mode = record["gate"], record["mode"]
    now = time.time()
    validate_record(record, gate, mode, identity, now)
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
                            if type(previous.get("observed_at")) is int else now)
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


def load_scope(identity, mode, gate):
    scope = secure_json(SCOPE)
    require(scope.get("old_sha") == OLD and scope.get("new_sha") == NEW
            and scope.get("mode") == mode
            and all(scope.get(key) == value for key, value in identity.items()), "unapproved-observer-scope")
    reference = scope.get("reference")
    require(isinstance(reference, str) and re.fullmatch(REFER, reference), "invalid-reference")
    interval = scope.get("interval_seconds")
    require(type(interval) is int and 1 <= interval <= 90, "unverified-observation-interval")
    if gate == "queue-drain":
        require(type(scope.get("redis_port")) is int and 1 <= scope["redis_port"] <= 65535
                and type(scope.get("redis_db")) is int and 0 <= scope["redis_db"] <= 2147483647
                and isinstance(scope.get("redis_prefix"), str)
                and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", scope["redis_prefix"])
                and isinstance(scope.get("redis_username"), str)
                and re.fullmatch(REFER, scope["redis_username"])
                and isinstance(scope.get("redis_auth"), str) and scope["redis_auth"], "invalid-redis-scope")
    if gate == "database-outbox-drain":
        expected = scope.get("expected_workloads")
        require(isinstance(expected, dict) and set(expected) == set(list(DB_TABLES)[:4])
                and all(type(n) is int and n >= 0 for n in expected.values()), "missing-approved-workload-counts")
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
    verify_private_file(PG_PASS.lstat())
    service = configparser.ConfigParser(interpolation=None, strict=True)
    with os.fdopen(os.open(PG_SERVICE, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), encoding="ascii") as file:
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
            "PGUSER": target["user"], "PGPASSFILE": str(PG_PASS), "PGCONNECT_TIMEOUT": "3"}


def postgres(sql):
    target = postgres_target()
    prologue = """BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '3000ms';
SET LOCAL lock_timeout = '1000ms';
SET LOCAL row_security = off;
SELECT 'primary', CASE WHEN pg_is_in_recovery() THEN 0 ELSE 1 END;
"""
    prologue += f"""SELECT 'observer', CASE WHEN current_user = '{target["user"]}' THEN 1 ELSE 0 END;
"""
    output = run(["psql", "-X", "-w", "-q", "-A", "-t", "-F", "|", "-v", "ON_ERROR_STOP=1"],
                 prologue + sql + "\nCOMMIT;\n",
                 postgres_environment(target))
    rows = {}
    for line in output.splitlines():
        key, separator, count = line.partition("|")
        require(separator and re.fullmatch(r"[a-z_]+(?:\.(?:leases|status\.[A-Z_]+))?", key)
                and re.fullmatch(r"[0-9]+", count) and key not in rows, "invalid-database-counts")
        rows[key] = int(count)
    require(rows.pop("primary", 0) == 1, "database-replica-or-unknown")
    require(rows.pop("observer", 0) == 1, "database-observer-identity-mismatch")
    return rows


def database_counts(scope):
    queries = []
    for table, (_, *columns) in DB_TABLES.items():
        queries.append(grouped_sql(table))
        if columns:
            queries.append(lease_sql(table, columns))
    counts = postgres("\n".join(queries))
    for table, (allowed, *columns) in DB_TABLES.items():
        prefix = f"{table}.status."
        require(all(key == prefix + allowed for key in counts if key.startswith(prefix)),
                "unexpected-database-status")
        if columns:
            require(counts.get(f"{table}.leases") == 0, "database-leases-present")
        if table in scope["expected_workloads"]:
            require(counts.get(prefix + allowed, 0) == scope["expected_workloads"][table],
                    "workload-cohort-mismatch")
    return counts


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


def docker_forwarding(rules):
    lines = rules.splitlines()
    # Restrict the supported prefix to unconditional jumps and drops. A
    # conditional or earlier verdict requires manual topology review.
    forward = [line for line in lines if line.startswith("-A FORWARD ")]
    docker = [line for line in lines if line.startswith("-A DOCKER-USER ")]
    require(forward[:1] == ["-A FORWARD -j DOCKER-USER"]
            and docker[:1] == ["-A DOCKER-USER -d 169.254.169.254/32 -j DROP"],
            "docker-forwarding-order-unverified")


def firewall_check():
    ids = [run(["id", "-u", f"cloudpilot-{role}"]) for role in ("api", "web", "worker")]
    require(all(re.fullmatch(UID, value) for value in ids) and len(set(ids)) == 3,
            "firewall-service-identities")
    nft_policy(json.loads(run(["nft", "-j", "-n", "list", "table", "inet", "cloudpilot_metadata"])),
               int(ids[0]))
    docker_forwarding(run(["iptables-save"]))
    # The full gate requires reviewed rule reachability, NAT, namespace and
    # workload topology observations beyond the provisioned table.
    raise Refusal("firewall-topology-review-required")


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


def collect(mode, gate, write):
    require(os.geteuid() == 0, "root-required")
    diagnostic = {"metadata-firewall": firewall_check, "identity-permissions": identity_check,
                  "dependency-health": dependency_check}.get(gate)
    if diagnostic:
        diagnostic()
    require(gate in DRAIN, "authoritative-observer-unavailable")
    require(mode != "preflight", "drain-requires-deploy-or-rollback")
    identity = scope_identity()
    scope = load_scope(identity, mode, gate)
    observer = {"queue-drain": queue_counts, "database-outbox-drain": database_counts,
                "recovery-drain": recovery_counts}[gate]
    if gate == "database-outbox-drain":
        observer = lambda selected: {**database_counts(selected), **require_dispatch_settled()}
    first = observer(scope)
    if gate == "queue-drain":
        require(all(count == 0 for count in first.values()), "queue-not-drained")
    time.sleep(scope["interval_seconds"])
    observed_at = int(time.time())
    second = observer(scope)
    require(first == second, "unstable-drain-observation")
    require(scope_identity() == identity and load_scope(identity, mode, gate) == scope,
            "observation-scope-changed")
    if write:
        publish(DIRECTORY, evidence(gate, mode, identity, scope["reference"], observed_at), identity)
    return {"gate": gate, "verdict": "pass", "counts": second, "published": write}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=MODES)
    parser.add_argument("gate", choices=GATES)
    parser.add_argument("--publish", action="store_true")
    args = parser.parse_args()
    try:
        result = collect(args.mode, args.gate, args.publish)
    except Refusal as error:
        print(json.dumps({"gate": args.gate, "verdict": "no-go", "reason": str(error)}))
        return 1
    except (OSError, ValueError, KeyError, TypeError, IndexError, configparser.Error):
        print(json.dumps({"gate": args.gate, "verdict": "no-go", "reason": "invalid-or-unavailable-observation"}))
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
