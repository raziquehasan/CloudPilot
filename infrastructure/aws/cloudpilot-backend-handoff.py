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
import secrets
import socket
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
from urllib.parse import urlencode

UNIT = "cloudpilot-execution-backend-sealed.service"
SYSTEMD = Path("/etc/systemd/system")
BASE = SYSTEMD / UNIT
DROPINS = SYSTEMD / (UNIT + ".d")
SOCKET_CHECK = DROPINS / "10-socket-readiness.conf"
PIN = DROPINS / "90-cloudpilot-signed-handoff.conf"
STATE = Path("/var/lib/cloudpilot-backend-handoff")
ROTATION_STATE = Path("/var/lib/cloudpilot-backend-trust-rotation/state.json")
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
STAGING_LABEL = "io.cloudpilot.backend-staging"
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


def active_signer(trust):
    """The single active release signer. Authorizations and new receipts
    are accepted only under this pin."""
    directory(trust)
    pub = trust / "signing.pub"
    pin = regular(trust / "signing.sha256", 65).decode("ascii").strip()
    check(matches(HEX, pin) and sha(regular(pub, 8192)) == pin, "untrusted-handoff-signer")
    return pub, pin


def historical_signers(trust):
    """Retired signers retained solely to verify previously issued,
    digest-pinned receipts. They can never authorize anything."""
    directory(trust)
    folder = trust / "historical"
    if not exists(folder):
        return []
    directory(folder)
    keys = []
    for entry in sorted(folder.iterdir()):
        check(entry.name.endswith(".pub") and matches(HEX, entry.name[:-4])
              and entry.is_file() and not entry.is_symlink(), "unsafe-historical-signer")
        raw = regular(entry, 8192)
        pin = sha(raw)
        check(entry.name == pin + ".pub", "historical-signer-pin-mismatch")
        keys.append((entry, pin))
    return keys


def rotation_pending():
    """Fail closed while a trust rotation journal records an incomplete swap.

    The rotation journal is replaced atomically, so a reader always sees a
    consistent snapshot. A missing journal means no rotation has run; a
    corrupt one raises and is refused by the caller's error boundary.
    """
    if not exists(ROTATION_STATE):
        return False
    ledger = read_json(regular(ROTATION_STATE, 1_048_576))
    last = ledger.get("last") if isinstance(ledger, dict) else None
    return not (last is None or last.get("complete") is True)


def signed_authorization(bundle, trust, now):
    directory(bundle, private=True)
    directory(trust.parent)
    check(not rotation_pending(), "trust-rotation-in-progress")
    pub, pin = active_signer(trust)
    raw = regular(bundle / "authorization.json", 8192)
    signature = bundle / "authorization.sig"
    regular(signature, 8192)
    backend["release"]["verify_signature"](raw, signature, pub, pin)
    doc = read_json(raw)
    check(isinstance(doc, dict) and set(doc) == {"format", "action", "issued", "expires", "scope", "barrier"},
          "invalid-handoff-authorization")
    barrier = doc["barrier"]
    check(isinstance(barrier, dict) and set(barrier) == {"epoch", "reference"}
          and type(barrier["epoch"]) is int and barrier["epoch"] >= 0
          and matches(r"[A-Za-z0-9][A-Za-z0-9._:/ -]{0,127}", barrier["reference"]),
          "invalid-handoff-barrier-approval")
    issued, expires = doc["issued"], doc["expires"]
    check(type(issued) is int and type(expires) is int and issued <= now < expires <= issued + 3600,
          "expired-or-invalid-handoff-authorization")
    return doc, pub, pin


def receipt_image(bundle, trust, side, target, *, container=None, reference_only=False,
                  allow_historical=None):
    check(side in {"prior", "candidate"}, "invalid-handoff-receipt-side")
    if allow_historical is None:
        allow_historical = side == "prior"
    receipt, sig = bundle / (side + ".json"), bundle / (side + ".sig")
    raw = regular(receipt, 4096)
    check(sha(raw) == target["receipt_sha256"], "handoff-receipt-digest-mismatch")
    regular(sig, 8192)
    # Receipts are provenance evidence pinned by digest inside an
    # active-signer authorization, not authorizations themselves. A receipt
    # issued before a trust rotation may verify under a pinned historical
    # signer; this is what keeps rollback to a pre-rotation backend possible.
    # New staging candidates always require the active signer (see below).
    keys = [active_signer(trust)]
    if allow_historical:
        keys += historical_signers(trust)
    pub = pin = None
    for candidate_pub, candidate_pin in keys:
        try:
            backend["release"]["verify_signature"](raw, sig, candidate_pub, candidate_pin)
        except Refusal:
            continue
        pub, pin = candidate_pub, candidate_pin
        break
    check(pub is not None, "untrusted-handoff-receipt-signer")
    if reference_only:
        return backend["approved_image"](target["commit"], receipt, sig, pub, pin, reference_only=True)
    return backend["approved_image"](target["commit"], receipt, sig, pub, pin, container=container)


def authorize(bundle, trust, host, now):
    doc, _, _ = signed_authorization(bundle, trust, now)
    check(doc["format"] == "cloudpilot-backend-handoff-v1" and doc["action"] in {"apply", "rollback"},
          "invalid-handoff-authorization")
    scope = doc["scope"]
    valid_scope(scope)
    check(scope["host"] == host, "wrong-handoff-host")
    for side in ("prior", "candidate"):
        target = scope[side]
        # Receipt digests are pinned by this active-signer authorization, so a
        # receipt is provenance evidence, not an authorization. The running
        # prior backend may be from either signer generation. An apply
        # candidate is new work and must carry an active-signer receipt; a
        # rollback candidate is a retained historical backend whose receipt
        # may verify under a pinned historical signer. Staging independently
        # requires the active signer for its candidate, so retired keys can
        # never mint new containers.
        receipt_image(bundle, trust, side, target, container=target["container"],
                      allow_historical=side == "prior" or doc["action"] == "rollback")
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
        self.dispatch_sealed()

    def dispatch_sealed(self):
        check(not exists(OPEN), "dispatch-open")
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

    def state_consumers(self):
        ids = command(*DOCKER, "ps", "--all", "--quiet", "--no-trunc").decode().split()
        check(all(matches(HEX, item) for item in ids), "invalid-backend-inventory")
        for index in range(0, len(ids), 100):
            for row in self.inspect(ids[index:index + 100]):
                if any(m.get("RW") and m.get("Source") and overlap(m["Source"]) for m in row["Mounts"]):
                    yield row

    def writers(self, allowed):
        for row in self.state_consumers():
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
            permitted = {pin_bytes(target["container"]) for target in (scope["prior"], scope.get("candidate", {}))
                         if "container" in target}
            check(regular(PIN, 8192) in permitted,
                  "unapproved-backend-pin")
        start = re.fullmatch(r"\{ path=/usr/bin/docker ; argv\[\]=/usr/bin/docker start -a "
                             r"([a-f0-9]{64}|cloudpilot-backend-[a-f0-9]{7,40}) ; ignore_errors=no ; .* \}", props["ExecStart"])
        check(start is not None and re.fullmatch(
            r"\{ path=/usr/bin/docker ; argv\[\]=/usr/bin/docker stop -t 30 " + start[1] +
            r" ; ignore_errors=no ; .* \}", props["ExecStop"]), "unapproved-backend-unit-command")
        return start[1], props["ActiveState"], props["MainPID"], props["NeedDaemonReload"]

    def named_candidate(self, name):
        ids = command(*DOCKER, "ps", "--all", "--quiet", "--no-trunc", "--filter", "name=^/" + name + "$")
        ids = ids.decode().split()
        check(not ids or (len(ids) == 1 and matches(HEX, ids[0])), "ambiguous-staged-backend")
        return ids[0] if ids else None

    def create_stopped(self, name, image, prior, marker):
        # Keep the Docker configuration in memory and on the privileged local socket.
        # This endpoint cannot pull an image, start a container or change an existing container.
        config = portable_config(prior)
        config["Labels"][STAGING_LABEL] = marker
        config.update(Image=image, HostConfig=prior["HostConfig"])
        path = "/v1.48/containers/create?" + urlencode({"name": name, "platform": "linux/amd64"})
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(60)
            sock.connect("/var/run/docker.sock")
            connection = http.client.HTTPConnection("localhost", timeout=60)
            connection.sock = sock
            try:
                connection.request("POST", path, body=json.dumps(config), headers={"Content-Type": "application/json"})
                response = connection.getresponse()
                check(response.status == 201, "backend-create-refused")
                result = read_json(response.read(8193))
                check(matches(HEX, result.get("Id")), "backend-create-unverified")
                return result["Id"]
            finally:
                connection.close()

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
    check(not rotation_pending(), "trust-rotation-in-progress")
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
    # It deliberately takes no lock itself; the rotation fence is read-only.
    check(not rotation_pending(), "trust-rotation-in-progress")
    last = journal.load()["last"]
    check(last is not None and last["target"] == target, "backend-pin-unauthorized")
    target_row, = host.inspect([target])
    check(not active(target_row), "backend-already-running-outside-supervisor")
    if not last["complete"]:
        check(time.time() < last["expires"], "pending-backend-handoff-expired")
        host.sealed(last["scope"]["transaction"])
    host.writers(set())


def portable_config(row):
    config = dict(row["Config"])
    config.pop("Image")
    if config.get("Hostname") == row["Id"][:12]:
        config["Hostname"] = ""
    config["Labels"] = dict(config.get("Labels") or {})
    config["Labels"].pop("org.opencontainers.image.revision", None)
    config["Labels"].pop(STAGING_LABEL, None)
    return config


def staging_configuration(row):
    _, host_config, mounts, _ = startup_configuration(row)
    networks = row["NetworkSettings"]["Networks"]
    check(host_config.get("NetworkMode") in {"default", "bridge"} and set(networks) == {"bridge"}
          and not host_config.get("AutoRemove") and not host_config.get("Links")
          and not host_config.get("VolumesFrom") and not host_config.get("PublishAllPorts")
          and not any(networks["bridge"].get(key) for key in
                      ("IPAMConfig", "Links", "Aliases", "DriverOpts", "GwPriority", "DNSNames"))
          and not any(mount["Type"] != "bind" for mount in row["Mounts"]),
          "unsupported-backend-staging-topology")
    env = configured(row)
    check(all(env.get(key) for key in ("BUILD_TOKEN", "RUNTIME_TOKEN", "RELEASE_OBSERVER_TOKEN")),
          "missing-scoped-backend-credentials")
    return portable_config(row), host_config, mounts


def launch_pin(row):
    config, host_config, mounts = staging_configuration(row)
    # The signed pin can leave the host. The full environment is compared in memory.
    config["Env"] = list(configured(row))
    return sha(json.dumps([config, host_config, mounts], sort_keys=True).encode())


def authorize_staging(bundle, trust, identity, now):
    doc, _, _ = signed_authorization(bundle, trust, now)
    check(doc["format"] == "cloudpilot-backend-staging-v1" and doc["action"] == "stage",
          "invalid-staging-authorization")
    scope = doc["scope"]
    check(isinstance(scope, dict) and set(scope) == {
        "transaction", "host", "base_unit_sha256", "socket_dropin_sha256", "prior",
        "candidate", "rollback", "launch_sha256",
    } and matches(TX, scope["transaction"]) and all(matches(HEX, scope[k]) for k in
          ("host", "base_unit_sha256", "socket_dropin_sha256", "rollback", "launch_sha256")),
          "invalid-staging-scope")
    check(scope["host"] == identity, "wrong-handoff-host")
    for side in ("prior", "candidate"):
        target = scope[side]
        fields = {"commit", "receipt_sha256"} | ({"container"} if side == "prior" else set())
        check(isinstance(target, dict) and set(target) == fields and matches(COMMIT, target["commit"])
              and matches(HEX, target["receipt_sha256"]), "invalid-staging-target")
        receipt_image(bundle, trust, side, target, reference_only=True)
    check(matches(HEX, scope["prior"]["container"]) and scope["prior"]["container"] != scope["rollback"]
          and scope["prior"]["commit"] != scope["candidate"]["commit"], "invalid-staging-baseline")
    return doc, trust


def staging_baseline(host, scope):
    prior, rollback = host.inspect([scope["prior"]["container"], scope["rollback"]])
    selected, state, pid, reload = host.unit(scope)
    check(selected in {prior["Id"], prior["Name"].lstrip("/")} and state == "active" and pid != "0"
          and reload == "no" and prior["State"]["Running"] and not prior["State"]["Paused"]
          and not prior["State"]["Restarting"] and not active(rollback), "backend-staging-baseline-mismatch")
    validate_containers(prior, prior)
    check(rollback["HostConfig"]["RestartPolicy"]["Name"] == "no", "uncontrolled-rollback-restart")
    host.writers({prior["Id"]})
    check(not exists(BLOCK) and probe_http(18094, "GET", "/_cloudpilot/backend-handoff") == (404, IDLE),
          "handoff-proxy-gate-unavailable")
    host.dispatch_sealed()
    return prior


def stage(host, journal, doc, bundle, trust):
    scope = doc["scope"]
    last = journal.load()["last"]
    check(last is None or last["complete"], "handoff-transaction-pending")
    prior = staging_baseline(host, scope)
    check(launch_pin(prior) == scope["launch_sha256"], "backend-staging-baseline-drift")
    receipt_image(bundle, trust, "prior", scope["prior"], container=prior["Id"])
    target = scope["candidate"]
    image = receipt_image(bundle, trust, "candidate", target)
    name = "cloudpilot-backend-" + target["commit"]
    state = journal.root / ("stage-" + target["commit"] + ".json")
    current = host.named_candidate(name)
    intent = read_json(regular(state, 8192)) if exists(state) else None
    check(not any(row["Config"]["Image"] == image and row["Id"] != current
                  for row in host.state_consumers()), "duplicate-backend-candidate")
    if intent is None:
        check(current is None, "untracked-backend-candidate")
        intent = {"scope": scope, "container": None, "marker": secrets.token_hex(32)}
        atomic(state, json.dumps(intent, sort_keys=True).encode())
    check(isinstance(intent, dict) and set(intent) == {"scope", "container", "marker"}
          and matches(HEX, intent["marker"]) and intent["scope"] == scope
          and intent["container"] in (None, current), "backend-staging-intent-mismatch")
    check(time.time() < doc["expires"], "backend-staging-authorization-expired")
    if current is None:
        current = host.create_stopped(name, image, prior, intent["marker"])
    check(current == host.named_candidate(name), "backend-staging-container-changed")
    candidate, = host.inspect([current])
    check((candidate["Config"].get("Labels") or {}).get(STAGING_LABEL) == intent["marker"],
          "backend-staging-container-untracked")
    # Pin the ID before subsequent checks. Retrying a failed verification must inspect this same ID.
    intent["container"] = current
    atomic(state, json.dumps(intent, sort_keys=True).encode())
    receipt_image(bundle, trust, "candidate", target, container=current)
    prior = staging_baseline(host, scope)
    candidate, = host.inspect([current])
    check(current not in {prior["Id"], scope["rollback"]} and candidate["Name"] == "/" + name
          and (candidate["Config"].get("Labels") or {}).get(STAGING_LABEL) == intent["marker"]
          and candidate["State"]["Status"] == "created" and not active(candidate)
          and candidate["RestartCount"] == 0, "backend-candidate-not-pristine")
    validate_containers(prior, candidate)
    check(staging_configuration(prior) == staging_configuration(candidate)
          and launch_pin(prior) == scope["launch_sha256"], "backend-staging-launch-settings-changed")
    check(time.time() < doc["expires"], "backend-staging-authorization-expired")
    return {"commit": target["commit"], "image": image, "container": current,
            "receipt_sha256": target["receipt_sha256"], "state": "created"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="command", required=True)
    execute = actions.add_parser("execute")
    execute.add_argument("bundle", type=Path)
    start = actions.add_parser("check-start")
    start.add_argument("container")
    staging = actions.add_parser("stage")
    staging.add_argument("bundle", type=Path)
    observe = actions.add_parser("observe-staging")
    observe.add_argument("prior")
    observe.add_argument("rollback")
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
        elif args.command == "observe-staging":
            check(matches(HEX, args.prior) and matches(HEX, args.rollback) and args.prior != args.rollback,
                  "invalid-staging-baseline")
            scope = {"host": sha(Path("/etc/machine-id").read_bytes().strip()),
                     "base_unit_sha256": sha(regular(BASE, 8192)),
                     "socket_dropin_sha256": sha(regular(SOCKET_CHECK, 8192)),
                     "prior": {"container": args.prior}, "rollback": args.rollback}
            scope["launch_sha256"] = launch_pin(staging_baseline(host, scope))
            print(json.dumps(scope, sort_keys=True))
        elif args.command == "stage":
            identity = sha(Path("/etc/machine-id").read_bytes().strip())
            # Authorization verification and staging share the transaction
            # lock, so a trust rotation (which needs the same lock) cannot
            # swap the signer between verification and use.
            with journal.locked():
                doc, trust = authorize_staging(args.bundle, TRUST, identity, int(time.time()))
                result = stage(host, journal, doc, args.bundle, trust)
            print(json.dumps(result, sort_keys=True))
        else:
            identity = sha(Path("/etc/machine-id").read_bytes().strip())
            # Reject bad signatures, wrong hosts and mixed receipts before
            # creating state, all inside the transaction lock.
            with journal.locked():
                authorization = authorize(args.bundle, TRUST, identity, int(time.time()))
                check(time.time() < authorization["expires"], "handoff-expired-before-transaction")
                advance(host, journal, authorization)
            print("Verified backend handoff. Keep admission sealed until the control-plane gates pass.")
    except Refusal as error:
        print(f"NO-GO [{error}]", file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError, http.client.HTTPException,
            tarfile.TarError):
        print("NO-GO [backend-handoff-evidence-unavailable]", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
