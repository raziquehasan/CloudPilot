#!/usr/bin/env python3
"""Build a private transport bundle or stage it locally for the offline signer."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tarfile
import tempfile

PIN = "7403edcf92e6aeb40fd39f9ea3f44d0d64864c8e"
ORIGIN = "https://getcloudpilot.in"
TOOLKIT = (
    "infrastructure/aws/cloudpilot-release.sh",
    "infrastructure/aws/cloudpilot-release-verify.py",
    "infrastructure/aws/cloudpilot-release-evidence.py",
    "infrastructure/aws/cloudpilot-release-migrate.py",
    "infrastructure/aws/cloudpilot-release-console-config.py",
    "infrastructure/aws/public-release.py",
    "infrastructure/nginx/cloudpilot-site.conf",
    "infrastructure/nginx/access-closed.conf",
    "infrastructure/nginx/access-restricted.conf",
    "infrastructure/nginx/console-proxy.conf",
    "infrastructure/nginx/console-allowlist.conf",
    "infrastructure/nginx/persona-public-proxy.conf",
    "infrastructure/aws/startup-readiness/readiness.mjs",
    "infrastructure/aws/workload-security/apply-metadata-firewall.sh",
    "infrastructure/aws/workload-security/cloudpilot-metadata-early.service",
    "infrastructure/aws/cloudpilot-release-console-bundle.py",
    "infrastructure/aws/ConsoleRelease.ps1",
    "infrastructure/aws/cloudpilot-release-features.py",
)
PHASE6_TOOLKIT = (
    "infrastructure/aws/cloudpilot-alerts-activation.sh",
    "infrastructure/aws/dedicated-alerts/cloudpilot-alerts.service.template",
    "infrastructure/aws/dedicated-alerts/alerts.env.example",
    "infrastructure/aws/dedicated-alerts/database-role.sql",
    "infrastructure/aws/dedicated-alerts/database-verify.sql",
    "infrastructure/aws/dedicated-alerts/database-grants.sql",
    "infrastructure/aws/dedicated-alerts/database-locking.sql",
    "infrastructure/nginx/alerts-dedicated.conf",
    "infrastructure/nginx/access-restricted-alerts.conf",
    "infrastructure/nginx/access-public.conf",
    "infrastructure/nginx/console-public-proxy.conf",
    "infrastructure/nginx/console-public-limits.conf",
    "infrastructure/nginx/console-rate-limits.conf",
    "infrastructure/aws/cloudpilot-console-access.py",
    "docs/production-console-access.md",
    "infrastructure/aws/cloudpilot-release-phase6.py",
    "infrastructure/aws/cloudpilot-backend-release.py",
    "infrastructure/aws/cloudpilot-backend-handoff.py",
    "infrastructure/aws/cloudpilot-firewall-snapshot.sh",
    "infrastructure/aws/cloudpilot-release-hosting-schema.json",
    "infrastructure/aws/workload-hosting",
    "infrastructure/nginx/workload-site.conf.template",
    "docs/phase-6-workload-release.md",
    "docs/phase-6-migration-recovery.md",
    "docs/phase6-registry-recovery-runbook.md",
    "infrastructure/aws/cloudpilot-persona-activation.sh",
    "infrastructure/aws/cloudpilot-persona-redis-acl.py",
    "infrastructure/aws/cloudpilot-submission-redis.py",
    "infrastructure/aws/submission-database-roles.sql",
    "infrastructure/aws/submission-database-fence.sql",
    "infrastructure/aws/submission-database-seal.sql",
    "infrastructure/aws/submission-database-check.sql",
    "infrastructure/aws/submission-backend.nginx.conf",
    "infrastructure/aws/submission-ingress.nginx.inc",
    "infrastructure/aws/workload-security/worker-isolated-only.conf",
    "infrastructure/infra-metrics-control",
    "infrastructure/monitoring/prometheus-config.py",
    "infrastructure/monitoring/docker-compose.persistent.yml",
    "docs/ai-assistant.md",
)
ARCHIVES = ("application.tar.gz", "toolkit.tar.gz", "landing-assets.tar.gz")
MEMBERS = {*ARCHIVES, "receipt.json", "provenance.json", "manifest.json"}


def run(*args, **options):
    return subprocess.run(args, check=True, **options)


def git(root, *args):
    return run("git", "--no-optional-locks", "-C", str(root), *args, text=True, stdout=subprocess.PIPE).stdout.strip()


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def release_commit(commit, release):
    require(re.fullmatch(r"[a-f0-9]{40}", commit)
            and re.fullmatch(rf"{commit}-[1-9][0-9]*-[1-9][0-9]*", release), "application release pin mismatch")
    return commit


def pack(app, toolkit, certificate, destination, release, phase6_commit=None):
    commit = release_commit(phase6_commit or PIN, release)
    require(git(app, "rev-parse", "HEAD") == commit and not git(app, "status", "--porcelain"),
            "application pin or checkout mismatch")
    if phase6_commit:
        require(git(toolkit, "rev-parse", "HEAD") == commit, "Phase 6 toolkit must use the reviewed commit")
    require(not destination.exists(), "destination already exists")
    destination.mkdir(mode=0o700)
    with tempfile.TemporaryDirectory() as temp:
        work = Path(temp)
        run("python3", "-I", str(toolkit / TOOLKIT[5]), "prepare", release, str(work / "assets"), cwd=app)
        run("python3", "-I", str(toolkit / TOOLKIT[5]), "verify", release, str(work / "assets"), cwd=app)
        require((app / "apps/api/dist/server.js").is_file() and (app / "apps/worker/dist/worker.js").is_file()
                and (app / "node_modules/prisma/build/index.js").is_file(), "incomplete built application")
        if phase6_commit:
            require(
                (app / "apps/api/dist/alerts-server.js").is_file(),
                "missing dedicated Alerts API artifact",
            )
        # Keep the exact shallow Git checkout and Linux modes for offline verification.
        run("tar", "--hard-dereference", "--exclude=./apps/web/.next/cache", "--exclude=./apps/web/.next/dev",
            "-I", "gzip -1", "-cf", str(work / "application.tar.gz"), "-C", str(app), ".")
        run("git", "-C", str(toolkit), "archive", "--format=tar.gz", "--output", str(work / "toolkit.tar.gz"),
            "HEAD", *TOOLKIT, *(PHASE6_TOOLKIT if phase6_commit else ()))
        run("tar", "-czf", str(work / "landing-assets.tar.gz"), "-C", str(work / "assets"), ".")
        receipt = {"application_commit": commit, "toolkit_commit": git(toolkit, "rev-parse", "HEAD"), "release": release,
                   "node": run("node", "--version", text=True, stdout=subprocess.PIPE).stdout.strip(),
                   "npm": run("npm", "--version", text=True, stdout=subprocess.PIPE).stdout.strip()}
        provenance = {"platform": "linux-x64", "node": receipt["node"], "npm": receipt["npm"],
                      "build": release, "tests": "reviewed-GitHub-Actions", "frontend_inputs": ORIGIN}
        (work / "provenance.json").write_text(json.dumps(provenance) + "\n", encoding="ascii")
        normalized = work / "normalized"
        unpack(work / "application.tar.gz", normalized)
        with (work / "manifest.json").open("x") as manifest:
            run("python3", "-I", str(toolkit / TOOLKIT[1]), "manifest", str(normalized), str(work / "provenance.json"),
                "--console-release-id", release, stdout=manifest)
        receipt["sha256"] = {name: digest(work / name) for name in sorted(MEMBERS - {"receipt.json"})}
        (work / "receipt.json").write_text(json.dumps(receipt, indent=2) + "\n", encoding="ascii")
        run("tar", "-cf", str(work / "envelope.tar"), "-C", str(work), *sorted(MEMBERS))
        envelope = destination / "cloudpilot-console.cms"
        run("openssl", "cms", "-encrypt", "-binary", "-stream", "-outform", "DER", "-aes-256-gcm",
            "-in", str(work / "envelope.tar"), "-out", str(envelope), str(certificate))
        print(f"{digest(envelope)}  cloudpilot-console.cms")
        print(f"Application {commit} | toolkit {receipt['toolkit_commit']} | release {release}")


def unpack(source, directory, *, expected_names=None):
    directory.mkdir(mode=0o700)
    with tarfile.open(source) as archive:
        if expected_names is not None:
            entries = archive.getmembers()
            require(len(entries) == len(expected_names) and {entry.name for entry in entries} == expected_names
                    and all(entry.isfile() for entry in entries), "unexpected transport members")
        def release_filter(member, target):
            safe = tarfile.data_filter(member, target)
            if safe is not None and member.isdir():
                return safe.replace(mode=member.mode & 0o755)
            return safe
        archive.extractall(directory, filter=release_filter)


def stage(envelope, key, destination, approved_digest, approved_toolkit, openssl="openssl", phase6_commit=None):
    require(re.fullmatch(r"[a-f0-9]{64}", approved_digest) and digest(envelope) == approved_digest
            and re.fullmatch(r"[a-f0-9]{40}", approved_toolkit), "transport or toolkit pin missing")
    require(not destination.exists(), "destination already exists")
    with tempfile.TemporaryDirectory() as temp:
        work = Path(temp)
        run(openssl, "cms", "-decrypt", "-binary", "-inform", "DER", "-in", str(envelope),
            "-inkey", str(key), "-out", str(work / "envelope.tar"))
        content = work / "content"
        unpack(work / "envelope.tar", content, expected_names=MEMBERS)
        receipt = json.loads((content / "receipt.json").read_text(encoding="ascii"))
        commit = release_commit(phase6_commit or PIN, receipt["release"])
        require(receipt["application_commit"] == commit and receipt["toolkit_commit"] == approved_toolkit
                and (not phase6_commit or approved_toolkit == commit)
                and set(receipt["sha256"]) == MEMBERS - {"receipt.json"}, "receipt pin mismatch")
        for name, expected in receipt["sha256"].items():
            require(digest(content / name) == expected, "transport member checksum mismatch")
        destination.mkdir(mode=0o700)
        for name in sorted(MEMBERS):
            shutil.copyfile(content / name, destination / name)
    print("Staged private archives and the unsigned manifest")


def freeze_git_index(app):
    # Git's index is outside the signed application tree. The runner reads it
    # as ubuntu without writing an index lock.
    directory = os.open(app / ".git", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        index = os.open("index", os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
        try:
            info = os.fstat(index)
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.geteuid(),
                    "unsafe staged Git index")
            os.fchmod(index, 0o444)
        finally:
            os.close(index)
    finally:
        os.close(directory)


def materialize(source, destination, phase6_commit=None):
    receipt = json.loads((source / "receipt.json").read_text(encoding="ascii"))
    commit = release_commit(phase6_commit or PIN, receipt["release"])
    require(receipt["application_commit"] == commit and (not phase6_commit or receipt["toolkit_commit"] == commit)
            and set(receipt["sha256"]) == MEMBERS - {"receipt.json"}, "receipt pin mismatch")
    for name, expected in receipt["sha256"].items():
        require(digest(source / name) == expected, "staged archive checksum mismatch")
    destination.mkdir(mode=0o755)
    for name in ARCHIVES:
        unpack(source / name, destination / name.removesuffix(".tar.gz"))
    app = destination / "application"
    require(git(app, "rev-parse", "HEAD") == commit and not git(app, "status", "--porcelain"), "staged application pin mismatch")
    verifier = destination / "toolkit" / TOOLKIT[1]
    run("python3", "-I", str(destination / "toolkit" / TOOLKIT[5]), "verify", receipt["release"],
        str(destination / "landing-assets"))
    checked = run("python3", "-I", str(verifier), "manifest", str(app), str(source / "provenance.json"),
                  "--console-release-id", receipt["release"], stdout=subprocess.PIPE).stdout
    require(checked == (source / "manifest.json").read_bytes(), "reconstructed application manifest mismatch")
    freeze_git_index(app)
    print("Materialized and verified the exact unsigned Linux release tree")


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    build = modes.add_parser("pack")
    for name in ("application", "toolkit", "certificate", "destination"):
        build.add_argument(name, type=lambda value: Path(value).resolve())
    build.add_argument("release")
    extract = modes.add_parser("stage")
    for name in ("envelope", "key", "destination"):
        extract.add_argument(name, type=lambda value: Path(value).resolve())
    extract.add_argument("approved_digest")
    extract.add_argument("approved_toolkit")
    extract.add_argument("--openssl", default="openssl")
    material = modes.add_parser("materialize")
    for name in ("source", "destination"):
        material.add_argument(name, type=lambda value: Path(value).resolve())
    for subcommand in (build, extract, material):
        subcommand.add_argument("--phase6-commit")
    args = parser.parse_args()
    if args.mode == "pack":
        pack(args.application, args.toolkit, args.certificate, args.destination, args.release, args.phase6_commit)
    elif args.mode == "stage":
        stage(args.envelope, args.key, args.destination, args.approved_digest, args.approved_toolkit,
              args.openssl, args.phase6_commit)
    else:
        materialize(args.source, args.destination, args.phase6_commit)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError, tarfile.TarError) as error:
        raise SystemExit(str(error) if type(error) is ValueError else "NO-GO [console bundle operation failed]") from None
