#!/usr/bin/env python3
"""Rotate the production backend-handoff release signer, fail closed.

This tool mutates only the backend-handoff trust directory on the
execution host. It never handles private keys: the replacement public
PEM arrives in a root-private package with a detached signature made by
the replacement key, and the package SHA-256 is approved independently.

Trust layout:

    backend-handoff-trust/
      signing.pub        active signer (authorizations + new receipts)
      signing.sha256     pin of the active signer
      historical/        retired signers, receipt verification only
        <sha256>.pub

The live pair is replaced by staged renames. Any interruption between
them leaves the pair inconsistent, which makes every authorization and
receipt check fail closed until `resume` completes the recorded swap.
"""
import argparse
import contextlib
import fcntl
import hashlib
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

HERE = Path(__file__).resolve().parent
release = runpy.run_path(str(HERE / "cloudpilot-release-verify.py"))
check, Refusal, json_object = (release[key] for key in ("check", "Refusal", "json_object"))
private_snapshot = release["private_snapshot"]
verify_signature = release["verify_signature"]

TRUST = Path("/etc/cloudpilot/backend-handoff-trust")
STATE = Path("/var/lib/cloudpilot-backend-trust-rotation")
SUBMISSION = Path("/var/lib/cloudpilot-submission")
HANDOFF_STATE = Path("/var/lib/cloudpilot-backend-handoff/state.json")
HANDOFF_DIR = Path("/var/lib/cloudpilot-backend-handoff")
HANDOFF_LOCK = HANDOFF_DIR / "lock"
HANDOFF_BLOCK = SUBMISSION / "backend-handoff.blocked"
HEX = r"[a-f0-9]{64}"
TX = r"[a-f0-9]{32}"
FORMAT = "cloudpilot-backend-trust-rotation-v1"
PAYLOAD = ("authorization.json", "authorization.sig", "signing.pub")
LEFTOVERS = ("signing.pub.retiring", "signing.sha256.retiring",
             "signing.pub.next", "signing.sha256.next")


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def read_json(raw):
    return json.loads(raw, object_pairs_hook=json_object)


def regular_file(path, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        check(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
              and not info.st_mode & 0o022 and info.st_size <= limit,
              "unsafe-trust-rotation-file")
        raw = stream.read(limit + 1)
    check(len(raw) <= limit, "oversized-trust-rotation-file")
    return raw


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def install(path, raw, mode=0o644):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    with os.fdopen(fd, "wb") as file:
        file.write(raw)
        file.flush()
        os.fsync(file.fileno())
    sync_dir(path.parent)


class Journal:
    def __init__(self, root):
        self.root = root
        self.path = root / "state.json"
        self.lock_path = root / "lock"

    @contextlib.contextmanager
    def locked(self):
        check(os.geteuid() == 0, "trust-rotation-requires-root")
        self.root.mkdir(mode=0o700, exist_ok=True)
        info = self.root.lstat()
        check(stat.S_ISDIR(info.st_mode) and info.st_uid == 0
              and stat.S_IMODE(info.st_mode) == 0o700, "unsafe-rotation-state")
        fd = os.open(self.lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "rb") as lock:
            meta = os.fstat(lock.fileno())
            check(stat.S_ISREG(meta.st_mode) and meta.st_uid == 0 and meta.st_nlink == 1
                  and not meta.st_mode & 0o077, "unsafe-rotation-lock")
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield

    def load(self):
        if not self.path.exists():
            return {"used": [], "last": None}
        raw = regular_file(self.path, 1_048_576)
        ledger = read_json(raw)
        check(isinstance(ledger, dict) and set(ledger) == {"used", "last"}
              and isinstance(ledger["used"], list) and len(ledger["used"]) <= 4096
              and all(isinstance(item, str) and re.fullmatch(HEX, item) for item in ledger["used"])
              and (ledger["last"] is None or isinstance(ledger["last"], dict)),
              "invalid-rotation-journal")
        return ledger

    def save(self, ledger):
        raw = json.dumps(ledger, sort_keys=True).encode()
        check(len(raw) <= 1_048_576, "rotation-journal-full")
        tmp = self.path.with_suffix(".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "wb") as file:
            file.write(raw)
            file.flush()
            os.fsync(file.fileno())
        os.replace(tmp, self.path)
        sync_dir(self.root)


def active_signer(trust):
    """Return (pub_path, pin, pem) for the live pair or refuse."""
    info = trust.lstat()
    check(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022,
          "unsafe-trust-directory")
    pin = regular_file(trust / "signing.sha256", 65).decode("ascii").strip()
    key = regular_file(trust / "signing.pub", 8192)
    check(len(key) <= 8192 and re.fullmatch(HEX, pin) and sha(key) == pin,
          "untrusted-active-signer")
    return trust / "signing.pub", pin, key


def historical_signers(trust):
    folder = trust / "historical"
    if not os.path.lexists(folder):
        return []
    info = folder.lstat()
    check(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022
          and not stat.S_ISLNK(info.st_mode), "unsafe-historical-directory")
    pins = []
    for entry in sorted(folder.iterdir()):
        check(entry.name.endswith(".pub") and re.fullmatch(HEX, entry.name[:-4]),
              "unsafe-historical-signer")
        raw = regular_file(entry, 8192)
        check(len(raw) <= 8192 and entry.name == sha(raw) + ".pub", "historical-signer-pin-mismatch")
        pins.append(sha(raw))
    return sorted(pins)


def machine_host():
    return sha(Path("/etc/machine-id").read_bytes().strip())


@contextlib.contextmanager
def handoff_locked():
    """Exclude the backend handoff operator for the whole rotation.

    Shares /var/lib/cloudpilot-backend-handoff/lock with the handoff
    journal's own lock, so authorization verification, signer selection
    and execution on the handoff side cannot interleave with a trust
    swap. Lock ordering is rotation-journal lock first, then this lock;
    the handoff never acquires the rotation lock, so no cycle can form.
    Both sides use LOCK_NB: contention is an immediate refusal, never a
    wait, so no deadlock is possible.
    """
    check(os.geteuid() == 0, "trust-rotation-requires-root")
    parent = HANDOFF_DIR.parent.lstat()
    check(stat.S_ISDIR(parent.st_mode) and parent.st_uid == 0 and not parent.st_mode & 0o022,
          "unsafe-handoff-parent")
    HANDOFF_DIR.mkdir(mode=0o700, exist_ok=True)
    info = HANDOFF_DIR.lstat()
    check(stat.S_ISDIR(info.st_mode) and info.st_uid == 0
          and stat.S_IMODE(info.st_mode) == 0o700, "unsafe-handoff-state")
    fd = os.open(HANDOFF_LOCK, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "rb") as lock:
        meta = os.fstat(lock.fileno())
        check(stat.S_ISREG(meta.st_mode) and meta.st_uid == 0 and meta.st_nlink == 1
              and not meta.st_mode & 0o077, "unsafe-handoff-lock")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refusal("backend-handoff-in-progress") from None
        yield


def dispatch_sealed():
    check(not os.path.lexists(SUBMISSION / "dispatch.open"), "dispatch-open")
    check(not os.path.lexists(HANDOFF_BLOCK), "backend-handoff-in-progress")
    if os.path.lexists(HANDOFF_STATE):
        ledger = read_json(regular_file(HANDOFF_STATE, 1_048_576))
        last = ledger.get("last") if isinstance(ledger, dict) else None
        check(last is None or last.get("complete") is True, "backend-handoff-pending")


def rsa3072(public_pem):
    out = subprocess.run(["openssl", "rsa", "-pubin", "-text", "-noout"],
                         input=public_pem, stdout=subprocess.PIPE,
                         stderr=subprocess.DEVNULL, timeout=15, check=True).stdout
    return out.splitlines()[:1] == [b"Public-Key: (3072 bit)"]


def verify_package(package, approved, host, now):
    files = private_snapshot(package, dict.fromkeys(PAYLOAD, 8192), exact=True)
    authorization = files["authorization.json"]
    check(sha(authorization) == approved, "rotation-approval-digest-mismatch")
    record = read_json(authorization)
    check(isinstance(record, dict) and set(record) == {
        "format", "host", "current_signer_sha256", "new_signer_sha256",
        "transaction", "issued", "expires", "reference",
    } and record["format"] == FORMAT
        and record["host"] == host and re.fullmatch(TX, record["transaction"])
        and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", record["reference"])
        and all(isinstance(record[key], str) and re.fullmatch(HEX, record[key])
                for key in ("current_signer_sha256", "new_signer_sha256"))
        and type(record["issued"]) is int and type(record["expires"]) is int
        and record["issued"] <= now < record["expires"] <= record["issued"] + 3600,
        "invalid-rotation-authorization")
    new_key = files["signing.pub"]
    check(sha(new_key) == record["new_signer_sha256"], "rotation-new-signer-pin-mismatch")
    check(rsa3072(new_key), "rotation-requires-rsa-3072")
    # The replacement key signs its own enrollment. Possession of the private
    # key is proven by this signature; the retired signer authorizes nothing.
    with tempfile.TemporaryDirectory() as directory:
        public = Path(directory) / "signing.pub"
        detached = Path(directory) / "authorization.sig"
        public.write_bytes(new_key)
        detached.write_bytes(files["authorization.sig"])
        verify_signature(authorization, detached, public, record["new_signer_sha256"])
    return record, new_key


def begin(journal, record, approval, new_key, phase):
    ledger = journal.load()
    ledger["last"] = {
        "authorization_sha256": approval, "transaction": record["transaction"],
        "old_pin": record["current_signer_sha256"], "new_pin": record["new_signer_sha256"],
        "new_signing_pub": new_key.decode("ascii"), "phase": phase, "complete": False,
    }
    journal.save(ledger)


def stage_swap(trust, new_key, new_pin):
    # The public key stays world-readable (0644); the pin file must be
    # 0600 to match the production enrollment checks in
    # Prepare-ProductionBackend.ps1.
    for path, raw, mode in (
        (trust / "signing.pub.next", new_key, 0o644),
        (trust / "signing.sha256.next", (new_pin + "\n").encode("ascii"), 0o600),
    ):
        if os.path.lexists(path):
            check(path.read_bytes() == raw, "conflicting-staged-trust")
            if stat.S_IMODE(path.lstat().st_mode) != mode:
                os.chmod(path, mode)
        else:
            install(path, raw, mode)
    sync_dir(trust)


def retire_current(trust, old_key, old_pin):
    folder = trust / "historical"
    if not os.path.lexists(folder):
        folder.mkdir(mode=0o755)
        sync_dir(trust)
    target = folder / (old_pin + ".pub")
    if os.path.lexists(target):
        check(target.read_bytes() == old_key, "conflicting-historical-signer")
    else:
        install(target, old_key, 0o644)


def swap(trust):
    """Rename the staged pair over the live pair. Any interruption leaves
    the pair inconsistent, which fails every check closed."""
    for live, staged in (("signing.pub", "signing.pub.next"), ("signing.sha256", "signing.sha256.next")):
        retiring = trust / (live + ".retiring")
        if os.path.lexists(retiring):
            os.unlink(retiring)
        if os.path.lexists(trust / staged):
            if os.path.lexists(trust / live):
                os.rename(trust / live, retiring)
                sync_dir(trust)
            os.rename(trust / staged, trust / live)
            sync_dir(trust)


def cleanup(trust):
    for name in LEFTOVERS:
        path = trust / name
        if os.path.lexists(path):
            os.unlink(path)
    sync_dir(trust)


def finish(journal, trust):
    _, new_pin, _ = active_signer(trust)
    ledger = journal.load()
    last = ledger["last"]
    check(last is not None and last.get("complete") is False
          and last["new_pin"] == new_pin
          and last["old_pin"] in historical_signers(trust), "rotation-reconcile-mismatch")
    cleanup(trust)
    last["complete"] = True
    ledger["used"].append(last["authorization_sha256"])
    journal.save(ledger)


def activate(journal, trust, package, approved, now):
    # The caller holds the rotation journal lock. This shared handoff lock
    # is always acquired second (rotation -> handoff ordering); the
    # handoff never takes the rotation lock, so no cycle can form.
    with handoff_locked():
        host = machine_host()
        record, new_key = verify_package(package, approved, host, now)
        _, old_pin, old_key = active_signer(trust)
        check(record["current_signer_sha256"] == old_pin, "rotation-current-signer-mismatch")
        check(record["new_signer_sha256"] != old_pin, "rotation-signer-must-change")
        dispatch_sealed()
        ledger = journal.load()
        check(approved not in ledger["used"], "rotation-authorization-replayed")
        check(ledger["last"] is None or ledger["last"]["complete"], "rotation-transaction-pending")
        historical_signers(trust)  # refuse to build on corrupt historical state
        begin(journal, record, approved, new_key, "historical")
        retire_current(trust, old_key, old_pin)
        begin(journal, record, approved, new_key, "staged")
        stage_swap(trust, new_key, record["new_signer_sha256"])
        begin(journal, record, approved, new_key, "swapped")
        swap(trust)
        finish(journal, trust)
    return approved, record["new_signer_sha256"]


def resume(journal, trust):
    with handoff_locked():
        _resume(journal, trust)


def _resume(journal, trust):
    ledger = journal.load()
    last = ledger["last"]
    check(last is not None and last.get("complete") is False, "no-pending-rotation")
    check(isinstance(last.get("new_signing_pub"), str)
          and sha(last["new_signing_pub"].encode("ascii")) == last["new_pin"]
          and re.fullmatch(HEX, last["old_pin"]) and re.fullmatch(HEX, last["new_pin"]),
          "invalid-rotation-journal")
    new_key = last["new_signing_pub"].encode("ascii")
    dispatch_sealed()
    try:
        _, current_pin, current_key = active_signer(trust)
    except (Refusal, OSError, ValueError):
        current_pin, current_key = None, None
    # Preserve the retired public key before completing the swap. It is
    # recovered from the retiring file or, when the swap never started,
    # from the still-live old pair.
    target = trust / "historical" / (last["old_pin"] + ".pub")
    if not os.path.lexists(target):
        candidates = []
        retiring = trust / "signing.pub.retiring"
        if os.path.lexists(retiring):
            candidates.append(retiring.read_bytes())
        if current_pin == last["old_pin"] and current_key is not None:
            candidates.append(current_key)
        check(any(sha(raw) == last["old_pin"] for raw in candidates),
              "rotation-reconcile-missing-retired-key")
        folder = trust / "historical"
        if not os.path.lexists(folder):
            folder.mkdir(mode=0o755)
            sync_dir(trust)
        install(target, next(raw for raw in candidates if sha(raw) == last["old_pin"]), 0o644)
    if current_pin != last["new_pin"]:
        stage_swap(trust, new_key, last["new_pin"])
        swap(trust)
    finish(journal, trust)


def context(trust):
    try:
        _, pin, _ = active_signer(trust)
        active = pin
    except (Refusal, OSError):
        active = None
    return {
        "format": "cloudpilot-backend-trust-context-v1",
        "host": machine_host(),
        "active_signer_sha256": active,
        "historical_signer_sha256": historical_signers(trust) if os.path.lexists(trust) else [],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="command", required=True)
    actions.add_parser("context")
    activate_cmd = actions.add_parser("activate")
    activate_cmd.add_argument("package", type=Path)
    activate_cmd.add_argument("approval")
    actions.add_parser("resume")
    args = parser.parse_args()
    journal = Journal(STATE)
    try:
        with journal.locked():
            if args.command == "context":
                print(json.dumps(context(TRUST), sort_keys=True))
            elif args.command == "activate":
                check(isinstance(args.approval, str) and re.fullmatch(HEX, args.approval),
                      "invalid-rotation-approval")
                approved, new_pin = activate(journal, TRUST, args.package, args.approval, int(time.time()))
                print(json.dumps({"activated": True, "authorization_sha256": approved,
                                  "signer_sha256": new_pin}, sort_keys=True))
            else:
                resume(journal, TRUST)
                print(json.dumps({"resumed": True}, sort_keys=True))
    except Refusal as error:
        print(f"NO-GO [{error}]", file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        print("NO-GO [trust-rotation-evidence-unavailable]", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
