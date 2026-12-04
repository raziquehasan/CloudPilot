#!/usr/bin/env python3
"""Build a private transport bundle or stage it locally for the offline signer."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile

PIN = "33ace87af6caec657ec8dc07479690a2b7b3a527"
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
    "infrastructure/aws/startup-readiness/readiness.mjs",
    "infrastructure/aws/workload-security/apply-metadata-firewall.sh",
    "infrastructure/aws/workload-security/cloudpilot-metadata-early.service",
    "infrastructure/aws/cloudpilot-release-console-bundle.py",
    "infrastructure/aws/ConsoleRelease.ps1",
)
ARCHIVES = ("application.tar.gz", "toolkit.tar.gz", "landing-assets.tar.gz")
MEMBERS = {*ARCHIVES, "receipt.json", "provenance.json", "manifest.json"}


def run(*args, **options):
    return subprocess.run(args, check=True, **options)


def git(root, *args):
    return run("git", "-C", str(root), *args, text=True, stdout=subprocess.PIPE).stdout.strip()


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def pack(app, toolkit, certificate, destination, release):
    require(re.fullmatch(rf"{PIN}-[1-9][0-9]*-[1-9][0-9]*", release)
            and git(app, "rev-parse", "HEAD") == PIN and not git(app, "status", "--porcelain"),
            "application pin or checkout mismatch")
    require(not destination.exists(), "destination already exists")
    destination.mkdir(mode=0o700)
    with tempfile.TemporaryDirectory() as temp:
        work = Path(temp)
        run("python3", "-I", str(toolkit / TOOLKIT[5]), "prepare", release, str(work / "assets"), cwd=app)
        run("python3", "-I", str(toolkit / TOOLKIT[5]), "verify", release, str(work / "assets"), cwd=app)
        require((app / "apps/api/dist/server.js").is_file() and (app / "apps/worker/dist/worker.js").is_file()
                and (app / "node_modules/prisma/build/index.js").is_file(), "incomplete built application")
        # Keep the exact shallow Git checkout and Linux modes for offline verification.
        run("tar", "--hard-dereference", "--exclude=./apps/web/.next/cache", "--exclude=./apps/web/.next/dev",
            "-I", "gzip -1", "-cf", str(work / "application.tar.gz"), "-C", str(app), ".")
        run("git", "-C", str(toolkit), "archive", "--format=tar.gz", "--output", str(work / "toolkit.tar.gz"),
            "HEAD", *TOOLKIT)
        run("tar", "-czf", str(work / "landing-assets.tar.gz"), "-C", str(work / "assets"), ".")
        receipt = {"application_commit": PIN, "toolkit_commit": git(toolkit, "rev-parse", "HEAD"), "release": release,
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
        print(f"Application {PIN} | toolkit {receipt['toolkit_commit']} | release {release}")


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


def stage(envelope, key, destination, approved_digest, approved_toolkit, openssl="openssl"):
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
        require(receipt["application_commit"] == PIN and receipt["toolkit_commit"] == approved_toolkit
                and re.fullmatch(rf"{PIN}-[1-9][0-9]*-[1-9][0-9]*", receipt["release"])
                and set(receipt["sha256"]) == MEMBERS - {"receipt.json"}, "receipt pin mismatch")
        for name, expected in receipt["sha256"].items():
            require(digest(content / name) == expected, "transport member checksum mismatch")
        destination.mkdir(mode=0o700)
        for name in sorted(MEMBERS):
            shutil.copyfile(content / name, destination / name)
    print("Staged private archives and the unsigned manifest")


def materialize(source, destination):
    receipt = json.loads((source / "receipt.json").read_text(encoding="ascii"))
    require(receipt["application_commit"] == PIN and set(receipt["sha256"]) == MEMBERS - {"receipt.json"}, "receipt pin mismatch")
    for name, expected in receipt["sha256"].items():
        require(digest(source / name) == expected, "staged archive checksum mismatch")
    destination.mkdir(mode=0o755)
    for name in ARCHIVES:
        unpack(source / name, destination / name.removesuffix(".tar.gz"))
    app = destination / "application"
    require(git(app, "rev-parse", "HEAD") == PIN and not git(app, "status", "--porcelain"), "staged application pin mismatch")
    verifier = destination / "toolkit" / TOOLKIT[1]
    run("python3", "-I", str(destination / "toolkit" / TOOLKIT[5]), "verify", receipt["release"],
        str(destination / "landing-assets"))
    checked = run("python3", "-I", str(verifier), "manifest", str(app), str(source / "provenance.json"),
                  "--console-release-id", receipt["release"], stdout=subprocess.PIPE).stdout
    require(checked == (source / "manifest.json").read_bytes(), "reconstructed application manifest mismatch")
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
    args = parser.parse_args()
    if args.mode == "pack":
        pack(args.application, args.toolkit, args.certificate, args.destination, args.release)
    elif args.mode == "stage":
        stage(args.envelope, args.key, args.destination, args.approved_digest, args.approved_toolkit, args.openssl)
    else:
        materialize(args.source, args.destination)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError, tarfile.TarError) as error:
        raise SystemExit(str(error) if type(error) is ValueError else "NO-GO [console bundle operation failed]") from None
