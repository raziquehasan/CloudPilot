#!/usr/bin/env python3
"""Offline release verification and private Linux incident inventory."""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import runpy
import stat
import subprocess
import tempfile
import time
from urllib.parse import urlsplit

STAGED = "0a4afa180bb5a4481548b619606fac031800b4b0"
CONSOLE_ORIGIN = "https://getcloudpilot.in"
CONSOLE_CDN = "https://d2a6s42jlrl91n.cloudfront.net"
INCIDENT_PATHS = (
    Path("/var/lib/cloudpilot-release-5.8.3b"),
    Path("/var/lib/cloudpilot-emergency-recovery.b6FQfcBX"),
)
REQUIRED = (
    "package-lock.json", "apps/api/dist/server.js", "apps/worker/dist/worker.js",
    "apps/web/.next/BUILD_ID", "apps/web/.next/server", "apps/web/.next/static", "node_modules",
)
RECOVERY_FILES = (
    "cloudpilot-release.sh", "cloudpilot-release-migrate.py", "cloudpilot-release-hosting-schema.json",
    "cloudpilot-release-verify.py", "cloudpilot-release-console-config.py",
    "cloudpilot-release-evidence.py", "cloudpilot-release-phase6.py",
    "cloudpilot-release-features.py",
    "submission-database-check.sql", "cloudpilot-submission-redis.py",
    "cloudpilot-persona-redis-acl.py",
)
RECOVERY_MANIFEST = "recovery-toolkit.json"
RECOVERY_SIGNATURE = "recovery-toolkit.sig"
ROTATION_APPLICATION = "8694812f79c3396628778107e74990850860a3a4"
ROTATION_MANIFEST_SHA256 = "52518a1ab943b0350fef8b95cdc5085f9de968db3476e427fd2bf0a6e45115ed"
ROTATION_REVIEW_BASE = "139e8a6c29007ff412d2d2590604dcaf3aff01bc"
ROTATION_DIRECTORY = "trust-rotation"
ROTATION_PAYLOAD = ("authorization.json", "signing.pub", "application.sig")
ROTATION_AUDIT = "activation.json"
TRANSACTION_FILES = ("prepared", "docker-invocation", "firewall-invocation", "fingerprint-key", "inputs.sha256",
                     "interruption-started", "migration-started") + tuple(
    f"cloudpilot-{role}.service.{kind}"
    for role in ("api", "web", "worker")
    for kind in ("settings", "console-settings", "conf")
)
ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C", "GIT_TERMINAL_PROMPT": "0",
       "GIT_CONFIG_NOSYSTEM": "1", "GIT_NO_REPLACE_OBJECTS": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_NO_LAZY_FETCH": "1"}


class Refusal(Exception):
    pass


def check(ok, stage):
    if not ok:
        raise Refusal(stage)


def verify_frontend_origin(origin, provenance):
    # The sole cleartext origin is the operator's local SSH port forward.
    check(origin == "http://localhost:8100" or re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::[0-9]+)?", origin),
          "unsupported-frontend-origin")
    check(provenance["frontend_inputs"] == origin, "frontend-origin-mismatch")


def console_commit(release):
    match = re.fullmatch(r"([a-f0-9]{40})-[1-9][0-9]*-[1-9][0-9]*", release)
    check(match and match[1] != STAGED, "invalid-console-release-id")
    return match[1]


def verify_console_build(root, release, provenance):
    verify_frontend_origin(CONSOLE_ORIGIN, provenance)
    output = root / "apps/web/.next"
    check((output / "BUILD_ID").read_text(encoding="ascii").strip() == release, "console-build-id-mismatch")
    config = json.loads((output / "required-server-files.json").read_bytes(), object_pairs_hook=json_object)["config"]
    check(config["assetPrefix"] == f"{CONSOLE_CDN}/assets/{release}", "console-asset-prefix-mismatch")


def json_object(pairs):
    value = dict(pairs)
    check(len(value) == len(pairs), "duplicate-json-key")
    return value


def command(args, *, root=None, stdin=None, timeout=30):
    result = subprocess.run(args, cwd=root, input=stdin, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, env=ENV, timeout=timeout, check=True)
    return result.stdout


def safe_name(name):
    check(name not in ("", ".", "..") and not any(ord(c) < 32 or ord(c) == 127 for c in name)
          and "\\" not in name, "unsafe-path")


def same_inode(before, after):
    return all(getattr(before, key) == getattr(after, key) for key in (
        "st_dev", "st_ino", "st_mode", "st_uid", "st_gid", "st_size",
        "st_nlink", "st_mtime_ns", "st_ctime_ns",
    ))


def open_root(root, flags):
    # Every component is pinned without following symlinks.
    check(root.is_absolute() and ".." not in root.parts, "unsafe-root")
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in root.parts[1:]:
            safe_name(part)
            next_fd = os.open(part, flags | os.O_DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = next_fd
        return fd
    except BaseException:
        os.close(fd)
        raise


def scan(root, *, incident=False, immutable=False, include_git=False):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    if incident:
        flags |= os.O_NOATIME
    entries = {}

    def add(directory, name, relative, allowed_device):
        safe_name(name)
        info = os.stat(name, dir_fd=directory, follow_symlinks=False)
        check(info.st_dev == allowed_device, "unexpected-device")
        mode = stat.S_IMODE(info.st_mode)
        if immutable:
            check(info.st_uid == 0 and (stat.S_ISLNK(info.st_mode) or not mode & 0o022), "writable-release-artifact")
            check(not stat.S_ISREG(info.st_mode) or info.st_nlink == 1, "linked-release-artifact")
        item = {"mode": mode}
        if incident:
            item.update(uid=info.st_uid, gid=info.st_gid, size=info.st_size,
                        device=info.st_dev, inode=info.st_ino, links=info.st_nlink)
        else:
            check(not mode & 0o7000, "unsafe-file-mode")
        entries[relative] = item
        if stat.S_ISLNK(info.st_mode):
            item["type"] = "symlink"
            if incident:
                item["review"] = "unexpected-symlink"
            else:
                item["target"] = os.readlink(name, dir_fd=directory)
        elif stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode):
            fd = os.open(name, flags, dir_fd=directory)
            try:
                check(same_inode(info, os.fstat(fd)), "tree-changed")
                if stat.S_ISDIR(info.st_mode):
                    item["type"] = "directory"
                    for child in sorted(os.listdir(fd)):
                        add(fd, child, f"{relative}/{child}", allowed_device)
                else:
                    item["type"] = "file"
                    sha = hashlib.sha256()
                    blob = hashlib.sha1(usedforsecurity=False)
                    blob.update(f"blob {info.st_size}\0".encode())
                    while chunk := os.read(fd, 1024 * 1024):
                        sha.update(chunk)
                        blob.update(chunk)
                    item["sha256"] = sha.hexdigest()
                    if not incident:
                        item["blob"] = blob.hexdigest()
                check(same_inode(info, os.fstat(fd)), "tree-changed")
            finally:
                os.close(fd)
        else:
            check(incident, "unsupported-file-type")
            item["type"] = stat.filemode(info.st_mode)[0]
        check(same_inode(info, os.stat(name, dir_fd=directory, follow_symlinks=False)), "tree-changed")

    fd = open_root(root, flags)
    try:
        info = os.fstat(fd)
        if immutable:
            check(info.st_uid == 0 and not info.st_mode & 0o022, "writable-release-root")
        if incident:
            entries["."] = dict(type="directory", mode=stat.S_IMODE(info.st_mode),
                                uid=info.st_uid, gid=info.st_gid, size=info.st_size,
                                device=info.st_dev, inode=info.st_ino, links=info.st_nlink)
        for name in sorted(os.listdir(fd)):
            if incident or include_git or name != ".git":
                add(fd, name, name, info.st_dev)
        check(same_inode(info, os.fstat(fd)), "tree-changed")
    finally:
        os.close(fd)
    if not incident:
        validate_links(entries)
    return entries


def validate_links(entries):
    for name, item in entries.items():
        if item["type"] != "symlink":
            continue
        target = item["target"]
        check(target and not target.startswith("/"), "unsafe-symlink")
        # Walk lexical components in inventory order, including nested links.
        remaining = target.split("/")
        resolved = list(PurePosixPath(name).parts[:-1])
        traversals = 0
        while remaining:
            part = remaining.pop(0)
            if part == "..":
                check(resolved, "unsafe-symlink")
                resolved.pop()
                continue
            if part == ".":
                continue
            safe_name(part)
            check(part != ".git", "unsafe-symlink")
            candidate = entries.get("/".join([*resolved, part]))
            check(candidate is not None, "dangling-symlink")
            if candidate["type"] == "symlink":
                traversals += 1
                other = candidate["target"]
                check(traversals <= 40 and other and not other.startswith("/"), "unsafe-symlink")
                remaining = other.split("/") + remaining
            else:
                check(not remaining or candidate["type"] == "directory", "unsafe-symlink")
                resolved.append(part)


def check_git(root, entries, commit):
    check(command(["git", "rev-parse", "--verify", "HEAD"], root=root).strip().decode() == commit,
          "wrong-git-commit")
    tracked = command(["git", "ls-tree", "-rz", commit], root=root)
    for record in tracked.split(b"\0")[:-1]:
        header, raw_name = record.split(b"\t", 1)
        mode, kind, oid = header.decode().split()
        entry = entries.get(raw_name.decode(), {})
        check(kind == "blob" and mode in ("100644", "100755", "120000"), "unsupported-git-entry")
        if mode == "120000":
            check(entry.get("type") == "symlink", "tracked-source-mismatch")
            data = entry["target"].encode()
            actual = hashlib.sha1(f"blob {len(data)}\0".encode() + data, usedforsecurity=False).hexdigest()
        else:
            check(entry.get("type") == "file" and bool(entry["mode"] & 0o111) == (mode == "100755"),
                  "tracked-source-mismatch")
            actual = entry["blob"]
        check(actual == oid, "tracked-source-mismatch")


def inspect(root, commit, *, immutable=False):
    if immutable:
        parent_fd = open_root(root.parent, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            parent = os.fstat(parent_fd)
            check(parent.st_uid == 0 and not parent.st_mode & 0o022, "writable-release-parent")
        finally:
            os.close(parent_fd)
    entries = scan(root, immutable=immutable)
    check(all(entries.get(name, {}).get("type") == ("directory" if name in REQUIRED[-3:] else "file")
              for name in REQUIRED), "required-artifact-missing")
    check_git(root, entries, commit)
    return entries


def create_manifest(root, provenance, commit=STAGED, *, immutable=False):
    check(set(provenance) == {"platform", "node", "npm", "build", "tests", "frontend_inputs"}
          and all(isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,255}", value)
                  for value in provenance.values()), "invalid-provenance")
    return {"format": 1, "commit": commit, "provenance": provenance,
            "entries": inspect(root, commit, immutable=immutable)}


def verify_signature(raw, signature, public_key, key_digest):
    key = public_key.read_bytes()
    check(hashlib.sha256(key).hexdigest() == key_digest, "untrusted-signing-key")
    with tempfile.TemporaryDirectory() as temp:
        pinned = Path(temp)
        (pinned / "key").write_bytes(key)
        (pinned / "sig").write_bytes(signature.read_bytes())
        try:
            command(["openssl", "dgst", "-sha256", "-verify", str(pinned / "key"),
                     "-signature", str(pinned / "sig")], stdin=raw)
        except subprocess.CalledProcessError:
            raise Refusal("invalid-manifest-signature") from None


def verify_manifest(root, manifest_path, signature, public_key, key_digest, commit=STAGED, *, immutable=False):
    raw = manifest_path.read_bytes()
    check(len(raw) <= 128 * 1024 * 1024, "manifest-too-large")
    verify_signature(raw, signature, public_key, key_digest)
    decoded = json.loads(raw, object_pairs_hook=json_object)
    check(isinstance(decoded, dict) and decoded.get("commit") == commit, "unexpected-manifest-commit")
    check(decoded == create_manifest(root, decoded["provenance"], commit, immutable=immutable), "manifest-tree-mismatch")
    return decoded["provenance"]


def persona_policy(directory, release, manifest, signer, signer_digest, approval_digest, audience):
    """Authorize one audience for the same immutable console build and pinned signer."""
    files = private_snapshot(directory, {"policy.json": 16384, "policy.sig": 8192}, exact=True)
    raw = files["policy.json"]
    policy_digest = hashlib.sha256(raw).hexdigest()
    check(policy_digest == approval_digest, "persona-approval-digest")
    with tempfile.TemporaryDirectory() as temporary:
        signature = Path(temporary) / "policy.sig"
        signature.write_bytes(files["policy.sig"])
        try:
            verify_signature(raw, signature, signer, signer_digest)
        except Refusal:
            raise Refusal("persona-policy-signature") from None

    with manifest.open("rb") as file:
        manifest_digest = hashlib.file_digest(file, "sha256").hexdigest()
    policy = json.loads(raw, object_pairs_hook=json_object)
    check(isinstance(policy, dict) and set(policy) == {"format", "releaseId", "manifestSha256", "dashboard", "public"}
          and policy["format"] == "phase6.1-persona-v1" and policy["releaseId"] == release
          and policy["manifestSha256"] == manifest_digest, "persona-release-binding")
    identifiers = {"agentId", "versionId", "projectId", "credentialId"}
    separate = {"agentId", "credentialId", "reviewReference"}
    for entry_audience in ("dashboard", "public"):
        entry = policy[entry_audience]
        if entry is None:
            continue
        check(isinstance(entry, dict) and set(entry) == identifiers | {"version", "snapshotSha256", "baseUrl", "reviewReference"}
              and all(isinstance(entry[key], str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", entry[key])
                      for key in identifiers)
              and type(entry["version"]) is int and 1 <= entry["version"] <= 2**53 - 1
              and isinstance(entry["snapshotSha256"], str) and re.fullmatch(r"[a-f0-9]{64}", entry["snapshotSha256"])
              and isinstance(entry["reviewReference"], str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", entry["reviewReference"])
              and entry["reviewReference"].startswith(entry_audience + ".")
              and len(entry["reviewReference"]) > len(entry_audience) + 1
              and isinstance(entry["baseUrl"], str) and re.fullmatch(r"https://[a-z0-9.-]+(?::[0-9]+)?/?", entry["baseUrl"]),
              "persona-agent-approval")
        origin = urlsplit(entry["baseUrl"])
        check(origin.hostname and origin.netloc == origin.hostname + (f":{origin.port}" if origin.port is not None else "")
              and origin.port != 443, "persona-origin")
    check(policy[audience] is not None, "persona-audience-unapproved")
    check(not (policy["dashboard"] and policy["public"]) or
          all(policy["dashboard"][key] != policy["public"][key] for key in separate), "persona-approval-isolation")
    return {"releaseId": release, "audience": audience, "manifestSha256": manifest_digest,
            "signerSha256": signer_digest, "policySha256": policy_digest}


def recovery_manifest(root, application_commit, toolkit_commit):
    check(all(isinstance(value, str) and re.fullmatch(r"[a-f0-9]{40}", value)
              for value in (application_commit, toolkit_commit)), "invalid-recovery-pin")
    return {"format": "phase6-recovery-v1", "application_commit": application_commit, "toolkit_commit": toolkit_commit,
            "files": {name: hashlib.sha256((root / name).read_bytes()).hexdigest() for name in RECOVERY_FILES}}


def verify_recovery_toolkit(root, application_commit, public_key, key_digest):
    check(os.geteuid() == 0, "root-required")
    parent = open_root(root.parent, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        status = os.fstat(parent)
        check(status.st_uid == 0 and not status.st_mode & 0o022, "writable-recovery-toolkit-parent")
    finally:
        os.close(parent)
    entries = scan(root, immutable=True, include_git=True)
    check(set(entries) == set(RECOVERY_FILES) | {RECOVERY_MANIFEST, RECOVERY_SIGNATURE}
          and all(entry["type"] == "file" for entry in entries.values()), "unexpected-recovery-toolkit-files")
    raw = (root / RECOVERY_MANIFEST).read_bytes()
    check(len(raw) <= 8192, "manifest-too-large")
    verify_signature(raw, root / RECOVERY_SIGNATURE, public_key, key_digest)
    manifest = json.loads(raw, object_pairs_hook=json_object)
    check(isinstance(manifest, dict) and manifest == recovery_manifest(root, application_commit, manifest.get("toolkit_commit")),
          "recovery-toolkit-checksum-or-pin-mismatch")
    return hashlib.sha256(raw).hexdigest()


def private_snapshot(directory, limits, *, exact=False, linkable=(), optional=()):
    check(os.geteuid() == 0, "root-required")
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    fd = open_root(directory, flags)
    try:
        info = os.fstat(fd)
        check(info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o700, "unsafe-rotation-directory")
        if exact:
            check(set(os.listdir(fd)) == set(limits), "unexpected-rotation-files")
        snapshot = {}
        for name, limit in limits.items():
            try:
                file_fd = os.open(name, flags, dir_fd=fd)
            except FileNotFoundError:
                if name in optional:
                    continue
                raise
            with os.fdopen(file_fd, "rb") as file:
                metadata = os.fstat(file.fileno())
                check(stat.S_ISREG(metadata.st_mode) and metadata.st_uid == 0
                      and stat.S_IMODE(metadata.st_mode) == 0o600
                      and (metadata.st_nlink == 1 or (name in linkable and metadata.st_nlink == 2))
                      and metadata.st_size <= limit, "unsafe-rotation-file")
                data = file.read(limit + 1)
                check(len(data) == metadata.st_size and same_inode(metadata, os.fstat(file.fileno())),
                      "rotation-file-changed")
                snapshot[name] = data
        return snapshot
    finally:
        os.close(fd)


def rotation_context(state, inputs, application):
    previous = {
        f"cloudpilot-{role}.service.previous.conf"
        for role in ("api", "web", "worker")
    }
    transaction_files = set(TRANSACTION_FILES) | previous
    files = private_snapshot(
        state, {name: 65536 for name in transaction_files},
        linkable={name for name in transaction_files if name.endswith(".conf")},
        optional=previous,
    )
    check(files["prepared"] == f"phase6-{application}-fingerprint-v2\n".encode("ascii")
          and re.fullmatch(rb"[a-f0-9]{64}\n", files["fingerprint-key"])
          and files["interruption-started"] == files["migration-started"] == b"", "invalid-rotation-transaction")
    original = private_snapshot(inputs, {"manifest.json": 128 * 1024 * 1024, "manifest.sig": 8192,
                                         "signing.pub": 8192, "signing.sha256": 65})
    old_pin = original["signing.sha256"].decode("ascii").strip()
    check(hashlib.sha256(original["signing.pub"]).hexdigest() == old_pin, "original-signer-pin-mismatch")
    app_digest = hashlib.sha256(original["manifest.json"]).hexdigest()
    check(application != ROTATION_APPLICATION or app_digest == ROTATION_MANIFEST_SHA256,
          "rotation-application-manifest-pin-mismatch")
    fingerprints = {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}
    transaction = json.dumps(fingerprints, sort_keys=True, separators=(",", ":")).encode("ascii")
    expected = {"application_commit": application, "application_manifest_sha256": app_digest,
                "original_signer_sha256": old_pin,
                "transaction_sha256": hashlib.sha256(transaction).hexdigest()}
    return expected, original


def verify_rotation(state, inputs, toolkit, application, package, approval=None):
    context, original = rotation_context(state, inputs, application)
    limits = dict.fromkeys(ROTATION_PAYLOAD, 8192)
    if approval is None:
        limits[ROTATION_AUDIT] = 4096
    package_files = private_snapshot(package, limits, exact=True)
    authorization = package_files["authorization.json"]
    approval_digest = hashlib.sha256(authorization).hexdigest()
    if approval is None:
        audit = json.loads(package_files[ROTATION_AUDIT], object_pairs_hook=json_object)
        check(isinstance(audit, dict) and set(audit) == {"authorization_sha256", "activated_at"}
              and type(audit["activated_at"]) is int and 0 < audit["activated_at"] <= int(time.time()),
              "invalid-rotation-activation")
        approval = audit["authorization_sha256"]
    check(isinstance(approval, str) and approval == approval_digest, "rotation-approval-digest-mismatch")
    record = json.loads(authorization, object_pairs_hook=json_object)
    check(isinstance(record, dict) and record.get("format") == "phase6-trust-rotation-v1"
          and record.get("review_base_commit") == ROTATION_REVIEW_BASE
          and set(record) == set(context) | {"format", "review_base_commit", "new_signer_sha256",
                                            "toolkit_commit", "toolkit_manifest_sha256", "reference"}
          and all(record[key] == value for key, value in context.items()),
          "rotation-authorization-context-mismatch")
    check(isinstance(record["reference"], str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", record["reference"])
          and all(isinstance(record[key], str) and re.fullmatch(r"[a-f0-9]{64}", record[key])
                  for key in ("new_signer_sha256", "toolkit_manifest_sha256"))
          and isinstance(record["toolkit_commit"], str) and re.fullmatch(r"[a-f0-9]{40}", record["toolkit_commit"])
          and record["toolkit_commit"] != ROTATION_REVIEW_BASE, "invalid-rotation-authorization")
    new_key = package_files["signing.pub"]
    old_key = original["signing.pub"]
    check(hashlib.sha256(new_key).hexdigest() == record["new_signer_sha256"], "rotation-new-signer-pin-mismatch")
    parameters = command(["openssl", "rsa", "-pubin", "-text", "-noout"], stdin=new_key)
    check(parameters.splitlines()[:1] == [b"Public-Key: (3072 bit)"], "rotation-requires-rsa-3072")
    encode = ["openssl", "pkey", "-pubin", "-outform", "DER"]
    check(command(encode, stdin=new_key) != command(encode, stdin=old_key), "rotation-signer-must-change")
    with tempfile.TemporaryDirectory() as directory:
        public = Path(directory) / "public.pem"
        detached = Path(directory) / "application.sig"
        public.write_bytes(new_key)
        detached.write_bytes(package_files["application.sig"])
        verify_signature(original["manifest.json"], detached, public, record["new_signer_sha256"])
        toolkit_digest = verify_recovery_toolkit(toolkit, application, public, record["new_signer_sha256"])
    check(toolkit_digest == record["toolkit_manifest_sha256"]
          and json.loads((toolkit / RECOVERY_MANIFEST).read_bytes(), object_pairs_hook=json_object)["toolkit_commit"]
          == record["toolkit_commit"], "rotation-reviewed-toolkit-mismatch")
    return approval_digest, toolkit_digest, package_files


def activate_rotation(state, approval, package_files):
    active = state / ROTATION_DIRECTORY
    check(not os.path.lexists(active), "rotation-already-activated")
    payload = dict(package_files)
    payload[ROTATION_AUDIT] = (json.dumps({"authorization_sha256": approval, "activated_at": int(time.time())},
                                         sort_keys=True) + "\n").encode("ascii")
    with tempfile.TemporaryDirectory(prefix=".rotation-", dir=state) as staging:
        pending = Path(staging) / "activation"
        pending.mkdir(mode=0o700)
        for name, data in payload.items():
            fd = os.open(pending / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as file:
                file.write(data)
                file.flush()
                os.fsync(file.fileno())
        for directory in (pending, Path(staging)):
            fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        # The runner holds the release lock. A concurrent activation already published here is nonempty.
        os.rename(pending, active)
        fd = os.open(state, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def rotation_command(args):
    state = args.state
    active = state / ROTATION_DIRECTORY
    if args.action == "rotation-context":
        context, _ = rotation_context(state, args.inputs, args.application)
        print(json.dumps(context, sort_keys=True))
        return
    if args.action == "rotation-current":
        if not os.path.lexists(active):
            check(args.application != ROTATION_APPLICATION, "rotation-required")
            print("legacy")
            return
        approval, toolkit, _ = verify_rotation(state, args.inputs, args.toolkit, args.application, active)
    else:
        check(not os.path.lexists(active), "rotation-already-activated")
        check(all(not os.path.lexists(state / marker) for marker in ("migration-verified", "rollback-verified")),
              "rotation-transaction-already-verified")
        approval, toolkit, package_files = verify_rotation(
            state, args.inputs, args.toolkit, args.application, args.package, args.approval,
        )
        if args.action == "rotation-activate":
            import fcntl

            lock = os.fstat(9)
            directory = os.stat("/var/lib")
            check(os.isatty(0) and (lock.st_dev, lock.st_ino) == (directory.st_dev, directory.st_ino),
                  "rotation-requires-release-runner")
            fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
            activate_rotation(state, approval, package_files)
    print(approval, toolkit)


def inventory(destination):
    check(os.geteuid() == 0, "root-required")
    parent = destination.parent
    fd = open_root(parent, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        check(info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o700, "unsafe-inventory-destination")
        check(not any(parent.is_relative_to(path) for path in INCIDENT_PATHS), "unsafe-inventory-destination")
        payload = {str(path): scan(path, incident=True) for path in INCIDENT_PATHS}
        safe_name(destination.name)
        output = os.open(destination.name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                         0o600, dir_fd=fd)
        with os.fdopen(output, "w", encoding="ascii") as file:
            json.dump(payload, file, sort_keys=True)
            file.write("\n")
            file.flush()
            os.fsync(file.fileno())
        os.fsync(fd)
    finally:
        os.close(fd)



def assignments(text):
    """Common literal subset of systemd EnvironmentFile and dotenv."""
    values = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        match = re.fullmatch(r"([A-Za-z_][A-Za-z_0-9]*)=([A-Za-z0-9_.,:/@%+?&=~-]*)", line)
        check(match and raw == line, "unsupported-environment-syntax")
        key, value = match.groups()
        check(key not in values, "duplicate-environment-variable")
        values[key] = value
    return values


def resolve(environment, files, dotenv, unset=()):
    values = assignments(environment)
    for text in files:
        values.update(assignments(text))
    for key in unset:
        check(re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*", key), "unsupported-unset-environment")
        values.pop(key, None)
    for text in dotenv:
        for key, value in assignments(text).items():
            values.setdefault(key, value)
    return values


def boolean(values, key, default):
    value = values.get(key, "").strip().lower()
    check(value in ("", "false", "true", "0", "1"), "unsupported-boolean")
    return default if not value else value in ("true", "1")


def target(value, schemes):
    parsed = urlsplit(value)
    check(parsed.scheme in schemes and parsed.hostname and parsed.path
          and not parsed.query and not parsed.fragment and "%" not in parsed.netloc,
          "unsupported-connection-target")
    if parsed.scheme in ("redis", "rediss"):
        check(re.fullmatch(r"/[0-9]+", parsed.path), "unsupported-redis-database")
        database = int(parsed.path[1:])
    else:
        check(re.fullmatch(r"/[A-Za-z0-9_]+", parsed.path), "unsupported-postgres-database")
        database = parsed.path[1:]
    return parsed.scheme, parsed.hostname, parsed.port or (6379 if "redis" in schemes else 5432), database


def check_effective(api, worker, database_api, database_worker, allowed, activations=None):
    approved = activations or {}
    for role, values, disabled, restrictions in (
        ("api", api, ("AWS_INVENTORY_ENABLED", "MANUAL_RECOVERY_ENABLED", "AUTO_RECOVERY_ENABLED"),
         ("RUNTIME_TRUSTED_LOCAL_ONLY",)),
        ("worker", worker, ("HEALTH_MONITORING_ENABLED", "MANUAL_RECOVERY_ENABLED", "AUTO_RECOVERY_ENABLED", "INFRASTRUCTURE_BOOT_RECOVERY_ENABLED"),
         ("BUILD_TRUSTED_LOCAL_ONLY", "RUNTIME_TRUSTED_LOCAL_ONLY")),
    ):
        role_approved = approved.get(role, {})
        for name in disabled:
            if role_approved.get(name) == "true":
                check(values.get(name) == "true", "unsafe-feature-policy")
            else:
                check(not boolean(values, name, False), "unsafe-feature-policy")
        check(all(boolean(values, name, True) for name in restrictions), "unsafe-feature-policy")
        repositories = {part.strip().lower() for part in values.get("BUILD_TRUSTED_REPOSITORIES", "").split(",")
                        if part.strip()}
        check(repositories == allowed, "repository-policy-mismatch")
    check(target(database_api.get("DATABASE_URL", ""), ("postgres", "postgresql"))
          == target(database_worker.get("DATABASE_URL", ""), ("postgres", "postgresql"))
          == target(api.get("DATABASE_URL", ""), ("postgres", "postgresql")), "database-target-mismatch")
    check(target(api.get("REDIS_URL", ""), ("redis", "rediss"))
          == target(worker.get("REDIS_URL", ""), ("redis", "rediss")), "redis-target-mismatch")
    prefixes = [values.get("QUEUE_PREFIX", "cloudpilot") for values in (api, worker)]
    check(all(re.fullmatch(r"[A-Za-z0-9_-]{1,128}", prefix) for prefix in prefixes)
          and prefixes[0] == prefixes[1], "queue-prefix-mismatch")


def private_plan(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
        info = os.fstat(file.fileno())
        check(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o600
              and info.st_nlink == 1 and info.st_size <= 1024 * 1024, "unsafe-configuration-input")
        return json.load(file, object_pairs_hook=json_object)


def configuration_plan(path):
    plan = private_plan(path)
    check(set(plan) in ({"api", "worker", "database_api", "database_worker", "approved_repositories"},
                        {"api", "worker", "database_api", "database_worker", "approved_repositories",
                         "feature_activations"}),
          "unsupported-configuration-plan")
    layers = []
    for role in ("api", "worker", "database_api", "database_worker"):
        layer = plan[role]
        check(set(layer) == {"environment", "files", "dotenv", "unset"}
              and isinstance(layer["environment"], str)
              and all(isinstance(layer[key], list) and all(isinstance(value, str) for value in layer[key])
                      for key in ("files", "dotenv", "unset")), "unsupported-configuration-plan")
        layers.append(resolve(**layer))
    allowed = plan["approved_repositories"]
    check(isinstance(allowed, list) and all(isinstance(item, str) and re.fullmatch(
        r"[a-z0-9_.-]+/[a-z0-9_.-]+", item) for item in allowed), "invalid-repository-policy")
    activations = None
    if "feature_activations" in plan:
        features = runpy.run_path(str(Path(__file__).with_name("cloudpilot-release-features.py")))
        try:
            activations = features["validate_assignments"](plan["feature_activations"])
        except (OSError, ValueError):
            check(False, "invalid-feature-activation")
    check_effective(*layers, set(allowed), activations)
    # This verifies submitted scopes only. Launch graph and systemd precedence
    # still require independent proof, so this command cannot publish a verdict.


def permission_probe(uid, gid, groups, checks):
    """Ask the kernel under the supplied identity, including its supplementary groups."""
    check(os.geteuid() == 0 and uid > 0 and gid > 0, "invalid-probe-identity")
    source = """
import json, os, sys
for path, required, denied in json.load(sys.stdin):
    if ((required and not os.access(path, required)) or
            (denied and os.access(path, denied))):
        sys.exit(1)
"""
    result = subprocess.run(["/usr/bin/python3", "-I", "-c", source],
                            input=json.dumps(checks).encode(), stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, env=ENV, timeout=8,
                            user=uid, group=gid, extra_groups=groups)
    check(result.returncode == 0, "filesystem-permission-mismatch")


def permissions_plan(path, *, console=False):
    plan = private_plan(path)
    check(set(plan) == {"api", "worker", "web"}, "invalid-permissions-plan")
    roots = ("/home/ubuntu/CloudPilot", f"/home/ubuntu/cloudpilot-releases/{'7403edc' if console else '0a4afa1'}")
    artifacts = {"api": "apps/api/dist/server.js", "worker": "apps/worker/dist/worker.js",
                 "web": "apps/web/.next/BUILD_ID"}
    for role, entry in plan.items():
        check(set(entry) == {"unit", "extra"}, "invalid-permissions-plan")
        unit = f"cloudpilot-{role}.service"

        def read_property(name):
            return command(["systemctl", "show", "--value", "-p", name, unit], timeout=5).decode().strip()

        properties = ("FragmentPath", "DropInPaths", "Requires", "After", "RequiresMountsFor")
        check(set(entry["unit"]) == set(properties), "missing-unit-source-review")
        for name in properties:
            seen = read_property(name)
            expected = entry["unit"][name]
            check(isinstance(expected, str), "invalid-permissions-plan")
            # The manager orders drop-ins by precedence and does not order edges.
            check((sorted(seen.split()) == sorted(expected.split()) if name in properties[2:]
                   else seen == expected), "unit-source-or-mount-mismatch")
        check(read_property("NeedDaemonReload") == "no"
              and read_property("ActiveState") == "active"
              and read_property("WorkingDirectory") == roots[0], "unexpected-unit-baseline")
        pid = read_property("MainPID")
        invocation = read_property("InvocationID")
        check(re.fullmatch(r"[1-9][0-9]*", pid) and re.fullmatch(r"[0-9a-f]{32}", invocation)
              and int(invocation, 16), "invalid-process-baseline")
        process = Path("/proc") / pid
        status = dict(line.split(":", 1) for line in (process / "status").read_text().splitlines() if ":" in line)
        uid, gid = (int(status[field].split()[1]) for field in ("Uid", "Gid"))
        groups = [int(group) for group in status["Groups"].split()]
        identity = f"cloudpilot-{role}"
        check(read_property("User") == read_property("Group") == identity
              and uid == int(command(["id", "-u", identity]).strip())
              and gid == int(command(["getent", "-s", "files", "group", identity]).split(b":")[2])
              and Path(os.readlink(process / "cwd")).is_relative_to(roots[0]), "unexpected-process-identity")
        paths = [(f"{root}/{artifacts[role]}", os.R_OK, os.W_OK) for root in roots]
        paths.extend((root, os.R_OK | os.X_OK, os.W_OK) for root in roots)
        for pathname in entry["extra"]:
            target = Path(pathname)
            check(target.is_absolute() and ".." not in target.parts, "invalid-permissions-path")
            paths.append((pathname, os.R_OK | os.W_OK | os.X_OK, 0))
        permission_probe(uid, gid, groups, paths)
        check(read_property("MainPID") == pid and read_property("InvocationID") == invocation,
              "service-process-changed")

def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="action", required=True)
    create = sub.add_parser("manifest")
    create.add_argument("root", type=Path)
    create.add_argument("provenance", type=Path)
    create.add_argument("--console-release-id")
    verify = sub.add_parser("verify")
    for argument in ("root", "manifest", "signature", "public_key"):
        verify.add_argument(argument, type=Path)
    verify.add_argument("key_digest")
    verify.add_argument("--immutable", action="store_true")
    verify.add_argument("--frontend-origin")
    verify.add_argument("--console-release-id")
    verify.add_argument("--persona-policy", type=Path)
    verify.add_argument("--persona-approval")
    verify.add_argument("--persona-audience", choices=("dashboard", "public"))
    recovery_create = sub.add_parser("recovery-manifest")
    recovery_create.add_argument("root", type=Path)
    recovery_create.add_argument("application_commit")
    recovery_create.add_argument("toolkit_commit")
    recovery_verify = sub.add_parser("verify-recovery-toolkit")
    recovery_verify.add_argument("root", type=Path)
    recovery_verify.add_argument("application_commit")
    recovery_verify.add_argument("public_key", type=Path)
    recovery_verify.add_argument("key_digest")
    rotation_actions = {"rotation-context", "rotation-current", "rotation-check", "rotation-activate"}
    for action in sorted(rotation_actions):
        rotation = sub.add_parser(action)
        rotation.add_argument("state", type=Path)
        rotation.add_argument("inputs", type=Path)
        rotation.add_argument("application")
        if action != "rotation-context":
            rotation.add_argument("toolkit", type=Path)
        if action in {"rotation-check", "rotation-activate"}:
            rotation.add_argument("package", type=Path)
            rotation.add_argument("approval")
    config = sub.add_parser("configuration-diagnostic")
    config.add_argument("private_plan", type=Path)
    permissions = sub.add_parser("permissions-diagnostic")
    permissions.add_argument("private_plan", type=Path)
    permissions.add_argument("--console", action="store_true")
    incident = sub.add_parser("inventory")
    incident.add_argument("destination", type=Path)
    args = parser.parse_args()
    try:
        if args.action == "recovery-manifest":
            print(json.dumps(recovery_manifest(args.root, args.application_commit, args.toolkit_commit), sort_keys=True))
            return 0
        if args.action == "verify-recovery-toolkit":
            print(verify_recovery_toolkit(args.root, args.application_commit, args.public_key, args.key_digest))
            return 0
        if args.action in rotation_actions:
            check(os.geteuid() == 0 and re.fullmatch(r"[a-f0-9]{40}", args.application), "invalid-rotation-invocation")
            rotation_command(args)
            return 0
        if args.action == "manifest":
            # Caller redirects to an approved private path outside the build.
            provenance = json.loads(args.provenance.read_bytes(), object_pairs_hook=json_object)
            commit = console_commit(args.console_release_id) if args.console_release_id is not None else STAGED
            value = create_manifest(args.root, provenance, commit)
            if args.console_release_id is not None:
                verify_console_build(args.root, args.console_release_id, provenance)
            print(json.dumps(value, sort_keys=True, separators=(",", ":")))
            return 0
        if args.action == "verify":
            persona = (args.persona_policy, args.persona_approval, args.persona_audience)
            if any(value is not None for value in persona):
                check(all(persona) and args.console_release_id is not None and args.immutable and os.geteuid() == 0
                      and re.fullmatch(r"[a-f0-9]{64}", args.persona_approval), "invalid-persona-verification")
            if args.console_release_id is not None:
                check(args.immutable and args.frontend_origin in (None, CONSOLE_ORIGIN), "console-verification-requires-immutable-https")
            commit = console_commit(args.console_release_id) if args.console_release_id is not None else STAGED
            provenance = verify_manifest(args.root, args.manifest, args.signature, args.public_key, args.key_digest,
                                         commit, immutable=args.immutable)
            if args.console_release_id is not None:
                verify_console_build(args.root, args.console_release_id, provenance)
            elif args.frontend_origin is not None:
                verify_frontend_origin(args.frontend_origin, provenance)
            if all(persona):
                receipt = persona_policy(args.persona_policy, args.console_release_id, args.manifest,
                                         args.public_key, args.key_digest, args.persona_approval, args.persona_audience)
                print(json.dumps(receipt, sort_keys=True, separators=(",", ":")))
                return 0
        elif args.action == "configuration-diagnostic":
            configuration_plan(args.private_plan)
            print("DIAGNOSTIC [configuration-literals-match]")
            return 0
        elif args.action == "permissions-diagnostic":
            permissions_plan(args.private_plan, console=args.console)
            print("DIAGNOSTIC [listed-permissions-match]")
            return 0
        else:
            inventory(args.destination)
    except Refusal as error:
        print(f"NO-GO [{error}]")
        return 1
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        print("NO-GO [verification-unavailable]")
        return 1
    print("PASS [verification-only]")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
