#!/usr/bin/env python3
"""Switch the signed backend pin through the existing sealed systemd service."""
import argparse
import contextlib
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import runpy
import stat
import subprocess
import sys
import tempfile
import time

UNIT = "cloudpilot-execution-backend-sealed.service"
SYSTEMD = Path("/etc/systemd/system")
BASE = SYSTEMD / UNIT
DROPINS = SYSTEMD / (UNIT + ".d")
SOCKET_CHECK = DROPINS / "10-socket-readiness.conf"
PIN = DROPINS / "90-cloudpilot-signed-handoff.conf"
STATE = Path("/var/lib/cloudpilot-backend-handoff")
SUBMISSION = Path("/var/lib/cloudpilot-submission")
BLOCK = SUBMISSION / "backend-handoff.blocked"
OPEN = SUBMISSION / "dispatch.open"
TRUST = Path("/etc/cloudpilot/backend-handoff-trust")
DOCKER = ("/usr/bin/docker", "--host", "unix:///var/run/docker.sock")
TOOL = Path(__file__).resolve()
INSTALLED = Path("/usr/local/libexec/cloudpilot/backend-handoff/cloudpilot-backend-handoff.py")
ROOTS = {Path("/var/lib/cloudpilot-isolated/state"), Path("/var/lib/cloudpilot-isolated/work")}
MOUNTS = ROOTS | {Path("/var/run/docker.sock"), Path("/run/cloudpilot-buildkit-patched/buildkitd.sock")}
PORT = {"8090/tcp": [{"HostIp": "127.0.0.1", "HostPort": "18090"}]}
HEX = r"[a-f0-9]{64}"
COMMIT = r"[a-f0-9]{40}"
TX = r"[a-f0-9]{32}"
SEAL = b"cloudpilot isolated dispatch sealed\n"
BLOCKED = b"cloudpilot backend handoff blocked\n"
IDLE = b"cloudpilot backend handoff idle\n"
backend = runpy.run_path(str(TOOL.with_name("cloudpilot-backend-release.py")))
check, Refusal, matches = (backend[key] for key in ("check", "Refusal", "matches"))
read_json = backend["read_json"]


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def directory(path, *, private=False):
    info = path.lstat()
    check(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid()
          and not info.st_mode & (0o077 if private else 0o022), "unsafe-handoff-directory")


def regular(path, limit):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        check(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and info.st_nlink == 1
              and not info.st_mode & 0o022 and info.st_size <= limit, "unsafe-handoff-file")
        raw = stream.read(limit + 1)
    check(len(raw) <= limit, "oversized-handoff-file")
    return raw


def exists(path):
    return os.path.lexists(path)


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic(path, raw, mode=0o600):
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".handoff-", delete=False) as tmp:
        work = Path(tmp.name)
        try:
            os.fchmod(tmp.fileno(), mode)
            tmp.write(raw)
            tmp.flush()
            os.fsync(tmp.fileno())
            os.replace(work, path)
            sync_dir(path.parent)
        finally:
            work.unlink(missing_ok=True)


class Journal:
    def __init__(self, root):
        self.root = root
        self.path = root / "state.json"

    @contextlib.contextmanager
    def locked(self):
        directory(self.root.parent)
        self.root.mkdir(mode=0o700, exist_ok=True)
        directory(self.root, private=True)
        sync_dir(self.root.parent)
        with os.fdopen(os.open(self.root / "lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "rb") as lock:
            info = os.fstat(lock.fileno())
            check(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and info.st_nlink == 1
                  and not info.st_mode & 0o077, "unsafe-handoff-lock")
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield

    def load(self):
        return read_json(regular(self.path, 1_048_576)) if exists(self.path) else {"last": None, "used": []}

    def save(self, ledger):
        raw = json.dumps(ledger, sort_keys=True).encode()
        check(len(raw) <= 1_048_576, "handoff-journal-full")
        atomic(self.path, raw)


def valid_scope(scope):
    check(isinstance(scope, dict) and set(scope) == {
        "transaction", "host", "base_unit_sha256", "socket_dropin_sha256",
        "prior", "candidate",
    }, "invalid-handoff-scope")
    check(matches(TX, scope["transaction"])
          and all(matches(HEX, scope[k]) for k in ("host", "base_unit_sha256", "socket_dropin_sha256")),
          "invalid-handoff-scope")
    for side in ("prior", "candidate"):
        target = scope[side]
        check(isinstance(target, dict) and set(target) == {"commit", "container", "receipt_sha256"}
              and matches(COMMIT, target["commit"]) and matches(HEX, target["container"])
              and matches(HEX, target["receipt_sha256"]), "invalid-handoff-target")
    check(all(scope["prior"][k] != scope["candidate"][k] for k in ("commit", "container", "receipt_sha256")),
          "identical-handoff-targets")


def authorize(bundle, trust, host, now):
    directory(bundle, private=True)
    directory(trust.parent)
    directory(trust)
    pub = trust / "signing.pub"
    pin = regular(trust / "signing.sha256", 65).decode("ascii").strip()
    check(matches(HEX, pin) and sha(regular(pub, 8192)) == pin, "untrusted-handoff-signer")
    raw = regular(bundle / "authorization.json", 8192)
    signature = bundle / "authorization.sig"
    regular(signature, 8192)
    backend["release"]["verify_signature"](raw, signature, pub, pin)
    doc = read_json(raw)
    check(isinstance(doc, dict) and set(doc) == {"format", "action", "issued", "expires", "scope", "barrier"}
          and doc["format"] == "cloudpilot-backend-handoff-v1" and doc["action"] in {"apply", "rollback"},
          "invalid-handoff-authorization")
    barrier = doc["barrier"]
    check(isinstance(barrier, dict) and set(barrier) == {"epoch", "reference"}
          and type(barrier["epoch"]) is int and barrier["epoch"] >= 0
          and matches(r"[A-Za-z0-9][A-Za-z0-9._:/ -]{0,127}", barrier["reference"]),
          "invalid-handoff-barrier-approval")
    issued, expires = doc["issued"], doc["expires"]
    check(type(issued) is int and type(expires) is int and issued <= now < expires <= issued + 3600,
          "expired-or-invalid-handoff-authorization")
    scope = doc["scope"]
    valid_scope(scope)
    check(scope["host"] == host, "wrong-handoff-host")
    for side in ("prior", "candidate"):
        target = scope[side]
        receipt, sig = bundle / (side + ".json"), bundle / (side + ".sig")
        check(sha(regular(receipt, 4096)) == target["receipt_sha256"], "handoff-receipt-digest-mismatch")
        regular(sig, 8192)
        backend["approved_image"](target["commit"], receipt, sig, pub, pin, container=target["container"])
    return doc


def command(*args, timeout=20):
    return subprocess.check_output(args, stderr=subprocess.DEVNULL, timeout=timeout)


def probe_http(port, method, path, token=None):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
    headers = {"Authorization": "Bearer " + token} if token else {}
    try:
        connection.request(method, path, headers=headers)
        response = connection.getresponse()
        return response.status, response.read(8192)
    finally:
        connection.close()


def configured(container):
    config = container["Config"]
    values = dict(item.split("=", 1) for item in config["Env"])
    check(len(values) == len(config["Env"]), "ambiguous-backend-environment")
    return values


def startup_configuration(row):
    host = dict(row["HostConfig"])
    # Docker materializes the unset OOM default as false once a container starts.
    if host.get("OomKillDisable") is None:
        host["OomKillDisable"] = False
    return ({key: row["Config"].get(key) for key in ("Env", "User", "WorkingDir", "Entrypoint", "Cmd")},
            host, sorted((item["Type"], item["Source"], item["Destination"], item["RW"])
                                     for item in row["Mounts"]),
            {name: value.get("IPAMConfig") for name, value in row["NetworkSettings"]["Networks"].items()})


def validate_containers(prior, candidate):
    check(startup_configuration(prior) == startup_configuration(candidate), "backend-launch-settings-changed")
    for row in (prior, candidate):
        config = row["HostConfig"]
        env = configured(row)
        check(config["PortBindings"] == PORT and config["RestartPolicy"]["Name"] == "no"
              and env.get("STATE_ROOT", "/var/lib/cloudpilot-isolated/state") == "/var/lib/cloudpilot-isolated/state"
              and env.get("WORK_ROOT", "/var/lib/cloudpilot-isolated/work") == "/var/lib/cloudpilot-isolated/work"
              and env.get("BACKEND_ID"), "unsafe-backend-launch-settings")
        binds = {Path(m["Destination"]): m for m in row["Mounts"]}
        for destination in MOUNTS:
            mount = binds[destination]
            check(mount["Type"] == "bind" and Path(mount["Source"]).resolve() == destination.resolve()
                  and (destination not in ROOTS or (mount["RW"] and destination.resolve() == destination)),
                  "unsafe-backend-state-binding")


def active(row):
    return any(row["State"].get(key) for key in ("Running", "Paused", "Restarting"))


def overlap(source):
    path = Path(source).resolve()
    roots = (root.resolve() for root in ROOTS)
    return any(path == root or path in root.parents or root in path.parents for root in roots)


class Host:
    def enter(self, tx):
        directory(SUBMISSION)
        check(not exists(OPEN), "dispatch-open")
        if exists(BLOCK):
            check(regular(BLOCK, 64) == tx.encode(), "another-handoff-blocks-dispatch")
        else:
            check(probe_http(18094, "GET", "/_cloudpilot/backend-handoff") == (404, IDLE),
                  "handoff-proxy-gate-unavailable")
            atomic(BLOCK, tx.encode(), 0o644)
        self.sealed(tx)

    def sealed(self, tx):
        check(not exists(OPEN) and regular(BLOCK, 64) == tx.encode(), "dispatch-not-sealed")
        check(probe_http(18094, "GET", "/_cloudpilot/backend-handoff") == (503, BLOCKED),
              "handoff-proxy-gate-inactive")
        for method, path in (("POST", "/v1/builds"), ("PUT", "/v1/networks/submission-barrier-probe"),
                             ("DELETE", "/v1/images/submission-barrier-probe")):
            check(probe_http(18094, method, path) == (503, SEAL), "dispatch-probe-unsealed")

    def leave(self, tx):
        self.sealed(tx)
        BLOCK.unlink()
        sync_dir(SUBMISSION)

    def inspect(self, ids):
        rows = read_json(command(*DOCKER, "container", "inspect", *ids))
        check([row["Id"] for row in rows] == list(ids), "container-id-changed")
        return rows

    def writers(self, allowed):
        ids = command(*DOCKER, "ps", "--all", "--quiet", "--no-trunc").decode().split()
        check(all(matches(HEX, item) for item in ids), "invalid-backend-inventory")
        for index in range(0, len(ids), 100):
            for row in self.inspect(ids[index:index + 100]):
                if any(m.get("RW") and m.get("Source") and overlap(m["Source"]) for m in row["Mounts"]):
                    check(row["HostConfig"]["RestartPolicy"]["Name"] == "no", "uncontrolled-backend-restart")
                    check(not active(row) or row["Id"] in allowed, "another-backend-writer")

    def unit(self, scope):
        directory(DROPINS)
        check(sha(regular(BASE, 8192)) == scope["base_unit_sha256"]
              and sha(regular(SOCKET_CHECK, 8192)) == scope["socket_dropin_sha256"]
              and set(DROPINS.glob("*.conf")) <= {SOCKET_CHECK, PIN}, "unreviewed-backend-unit")
        raw = command("systemctl", "show", "--all", *(arg for prop in (
            "FragmentPath", "DropInPaths", "Type", "ExecStart", "ExecStop", "ActiveState", "MainPID",
            "NeedDaemonReload",
        ) for arg in ("-p", prop)), UNIT).decode()
        props = dict(line.split("=", 1) for line in raw.splitlines() if "=" in line)
        check(props["Type"] == "simple" and props["FragmentPath"] == str(BASE)
              and set(props["DropInPaths"].split()) <= {str(SOCKET_CHECK), str(PIN)}
              and str(SOCKET_CHECK) in props["DropInPaths"].split(), "unapproved-effective-backend-unit")
        if exists(PIN):
            check(regular(PIN, 8192) in {pin_bytes(scope[k]["container"]) for k in ("prior", "candidate")},
                  "unapproved-backend-pin")
        start = re.fullmatch(r"\{ path=/usr/bin/docker ; argv\[\]=/usr/bin/docker start -a "
                             r"([a-f0-9]{64}|cloudpilot-backend-[a-f0-9]{7,40}) ; ignore_errors=no ; .* \}", props["ExecStart"])
        check(start is not None and re.fullmatch(
            r"\{ path=/usr/bin/docker ; argv\[\]=/usr/bin/docker stop -t 30 " + start[1] +
            r" ; ignore_errors=no ; .* \}", props["ExecStop"]), "unapproved-backend-unit-command")
        return start[1], props["ActiveState"], props["MainPID"], props["NeedDaemonReload"]

    def pin(self, scope, permitted, target):
        # Pin contents can only be one of the two authorized exact container IDs.
        if exists(PIN):
            check(regular(PIN, 8192) in {pin_bytes(value) for value in permitted}, "unapproved-backend-pin")
        atomic(PIN, pin_bytes(target), 0o644)
        command("systemctl", "daemon-reload")
        loaded, state, pid, reload = self.unit(scope)
        check(loaded == target and state in {"inactive", "failed"} and pid == "0" and reload == "no",
              "backend-pin-not-loaded")

    def service(self, action):
        command("systemctl", action, UNIT, timeout=110)

    def ready(self, target, tx):
        deadline = time.monotonic() + 30
        while True:
            before, = self.inspect([target])
            check(not before["State"]["Paused"] and not before["State"]["Restarting"], "target-backend-unstable")
            if before["State"]["Running"]:
                break
            check(time.monotonic() < deadline, "backend-start-readiness-timeout")
            time.sleep(1)
        env = configured(before)
        check(env.get("BUILD_TOKEN") != env.get("RUNTIME_TOKEN"), "backend-health-credentials-not-isolated")
        for token_key in ("BUILD_TOKEN", "RUNTIME_TOKEN"):
            check(matches(r"[A-Za-z0-9_-]{32,128}", env.get(token_key)), "missing-backend-health-credential")
            while True:
                try:
                    code, raw = probe_http(18094, "GET", "/healthz", env[token_key])
                    if code == 200:
                        health = read_json(raw)
                        check(health["status"] == "ok" and health["backendId"] == env["BACKEND_ID"]
                              and all(health["capabilities"].get(key) is True for key in (
                                  "strongIsolation", "resourceLimits", "networkIsolation")),
                              "wrong-backend-health-identity")
                        break
                except OSError:
                    pass
                check(time.monotonic() < deadline, "backend-readiness-timeout")
                time.sleep(1)
        after, = self.inspect([target])
        check(after["State"]["Running"] and before["State"]["StartedAt"] == after["State"]["StartedAt"]
              and before["RestartCount"] == after["RestartCount"], "backend-restarted-during-readiness")
        self.writers({target})
        self.sealed(tx)


def pin_bytes(target):
    return ("[Service]\nExecStartPre=/usr/bin/python3 -I " + str(INSTALLED) +
            " check-start " + target + "\nExecStart=\nExecStart=/usr/bin/docker start -a " +
            target + "\nExecStop=\nExecStop=/usr/bin/docker stop -t 30 " + target + "\n").encode()


def advance(host, journal, authorization):
    action, scope = authorization["action"], authorization["scope"]
    tx, prior, candidate = scope["transaction"], scope["prior"]["container"], scope["candidate"]["container"]
    source, target = (prior, candidate) if action == "apply" else (candidate, prior)
    ledger = journal.load()
    last = ledger["last"]
    same = last is not None and last["scope"]["transaction"] == tx
    if same:
        check(last["scope"] == scope and (last["action"] == action or action == "rollback"),
              "handoff-scope-changed")
    else:
        check(action == "apply" and tx not in ledger["used"] and (last is None or last["complete"]),
              "unrecognized-or-replayed-handoff")

    old, new = host.inspect([prior, candidate])
    validate_containers(old, new)
    selected, state, pid, reload = host.unit(scope)
    selected_id = {row["Name"].lstrip("/"): row["Id"] for row in (old, new)}.get(selected, selected)
    if not same:
        check(selected_id == source and state == "active" and pid != "0" and reload == "no"
              and old["State"]["Running"] and not active(new), "backend-baseline-mismatch")
    else:
        check(selected_id in {source, target}, "handoff-unit-target-unknown")
    host.writers({selected_id})

    if same and last["action"] == action and last["complete"]:
        check(selected == target and state == "active" and pid != "0" and reload == "no",
              "completed-handoff-drifted")
        if exists(BLOCK):
            host.ready(target, tx)
            host.leave(tx)
        return

    host.enter(tx)
    if not same:
        ledger["used"].append(tx)
    ledger["last"] = {"scope": scope, "action": action, "target": target, "barrier": authorization["barrier"],
                      "expires": authorization["expires"], "complete": False}
    journal.save(ledger)
    running_target = selected == target and state == "active" and pid != "0" and reload == "no"
    if not running_target:
        host.sealed(tx)
        host.service("stop")
        host.writers(set())
        check(not any(active(row) for row in host.inspect([prior, candidate])), "backend-did-not-stop")
        host.pin(scope, {source, target}, target)
    try:
        if not running_target:
            host.sealed(tx)
            check(time.time() < authorization["expires"], "handoff-expired-before-start")
            host.service("start")
        check(host.unit(scope)[0:2] == (target, "active"), "backend-supervisor-not-ready")
        host.ready(target, tx)
    except (Refusal, OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError, http.client.HTTPException):
        # Do not leave systemd retrying a failed target while waiting for an approved recovery decision.
        host.sealed(tx)
        check(host.unit(scope)[0] == target, "failed-backend-pin-changed")
        host.service("stop")
        raise
    check(time.time() < authorization["expires"], "handoff-expired-before-completion")
    ledger["last"]["complete"] = True
    journal.save(ledger)
    host.leave(tx)


def check_start(host, journal, target):
    # The supervisor calls this while the operator process holds the transaction lock.
    last = journal.load()["last"]
    check(last is not None and last["target"] == target, "backend-pin-unauthorized")
    target_row, = host.inspect([target])
    check(not active(target_row), "backend-already-running-outside-supervisor")
    if not last["complete"]:
        check(time.time() < last["expires"], "pending-backend-handoff-expired")
        host.sealed(last["scope"]["transaction"])
    host.writers(set())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="command", required=True)
    execute = actions.add_parser("execute")
    execute.add_argument("bundle", type=Path)
    start = actions.add_parser("check-start")
    start.add_argument("container")
    args = parser.parse_args()
    host, journal = Host(), Journal(STATE)
    try:
        check(os.geteuid() == 0, "backend-handoff-requires-root")
        check(TOOL == INSTALLED, "backend-handoff-tool-not-installed")
        directory(TOOL.parent)
        if args.command == "check-start":
            check(matches(HEX, args.container), "invalid-start-pin")
            directory(STATE, private=True)
            check_start(host, journal, args.container)
        else:
            identity = sha(Path("/etc/machine-id").read_bytes().strip())
            # Reject bad signatures, wrong hosts and mixed receipts before creating state.
            authorization = authorize(args.bundle, TRUST, identity, int(time.time()))
            with journal.locked():
                check(time.time() < authorization["expires"], "handoff-expired-before-transaction")
                advance(host, journal, authorization)
            print("Verified backend handoff. Keep admission sealed until the control-plane gates pass.")
    except Refusal as error:
        print(f"NO-GO [{error}]", file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError, http.client.HTTPException):
        print("NO-GO [backend-handoff-evidence-unavailable]", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
