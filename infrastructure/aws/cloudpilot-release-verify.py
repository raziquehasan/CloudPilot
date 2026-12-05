#!/usr/bin/env python3
"""Offline release verification and private Linux incident inventory."""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import tempfile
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
)
RECOVERY_MANIFEST = "recovery-toolkit.json"
RECOVERY_SIGNATURE = "recovery-toolkit.sig"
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


def scan(root, *, incident=False, immutable=False):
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
            if incident or name != ".git":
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
    entries = scan(root, immutable=True)
    check(set(entries) == set(RECOVERY_FILES) | {RECOVERY_MANIFEST, RECOVERY_SIGNATURE}
          and all(entry["type"] == "file" for entry in entries.values()), "unexpected-recovery-toolkit-files")
    raw = (root / RECOVERY_MANIFEST).read_bytes()
    check(len(raw) <= 8192, "manifest-too-large")
    verify_signature(raw, root / RECOVERY_SIGNATURE, public_key, key_digest)
    manifest = json.loads(raw, object_pairs_hook=json_object)
    check(isinstance(manifest, dict) and manifest == recovery_manifest(root, application_commit, manifest.get("toolkit_commit")),
          "recovery-toolkit-checksum-or-pin-mismatch")
    return hashlib.sha256(raw).hexdigest()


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


def check_effective(api, worker, database_api, database_worker, allowed):
    for values, disabled, restrictions in (
        (api, ("AWS_INVENTORY_ENABLED", "MANUAL_RECOVERY_ENABLED", "AUTO_RECOVERY_ENABLED"),
         ("RUNTIME_TRUSTED_LOCAL_ONLY",)),
        (worker, ("HEALTH_MONITORING_ENABLED", "MANUAL_RECOVERY_ENABLED", "AUTO_RECOVERY_ENABLED"),
         ("BUILD_TRUSTED_LOCAL_ONLY", "RUNTIME_TRUSTED_LOCAL_ONLY")),
    ):
        check(not any(boolean(values, name, False) for name in disabled)
              and all(boolean(values, name, True) for name in restrictions), "unsafe-feature-policy")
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
    check(set(plan) == {"api", "worker", "database_api", "database_worker", "approved_repositories"},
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
    check_effective(*layers, set(allowed))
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
    recovery_create = sub.add_parser("recovery-manifest")
    recovery_create.add_argument("root", type=Path)
    recovery_create.add_argument("application_commit")
    recovery_create.add_argument("toolkit_commit")
    recovery_verify = sub.add_parser("verify-recovery-toolkit")
    recovery_verify.add_argument("root", type=Path)
    recovery_verify.add_argument("application_commit")
    recovery_verify.add_argument("public_key", type=Path)
    recovery_verify.add_argument("key_digest")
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
            if args.console_release_id is not None:
                check(args.immutable and args.frontend_origin in (None, CONSOLE_ORIGIN), "console-verification-requires-immutable-https")
            commit = console_commit(args.console_release_id) if args.console_release_id is not None else STAGED
            provenance = verify_manifest(args.root, args.manifest, args.signature, args.public_key, args.key_digest,
                                         commit, immutable=args.immutable)
            if args.console_release_id is not None:
                verify_console_build(args.root, args.console_release_id, provenance)
            elif args.frontend_origin is not None:
                verify_frontend_origin(args.frontend_origin, provenance)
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
