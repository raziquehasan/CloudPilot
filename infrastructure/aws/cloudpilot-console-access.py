#!/usr/bin/env python3
"""Offline console approval and atomic, durable Linux Nginx activation."""
import argparse
from contextlib import contextmanager
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile


ROOT = Path("/etc/nginx/cloudpilot/console-access")
MANAGER = Path("/usr/local/libexec/cloudpilot/console-access.py")
RATES = Path("/etc/nginx/conf.d/cloudpilot-console-access.conf")
DROP_IN = Path("/etc/systemd/system/nginx.service.d/90-cloudpilot-console-access.conf")
SITE_DIRS = (Path("/etc/nginx/sites-available"), Path("/etc/nginx/conf.d"))
LOCK = Path("/var/lib")  # Same lock as release and dedicated Alerts activation.
PREFIX = "/etc/nginx/cloudpilot/"
FILES = (
    "cloudpilot-console-access.py", "cloudpilot-site.conf", "access-closed.conf",
    "access-restricted.conf", "access-restricted-alerts.conf", "access-public.conf",
    "console-proxy.conf", "console-allowlist.conf", "console-public-proxy.conf",
    "console-public-limits.conf", "console-rate-limits.conf", "persona-public-proxy.conf",
    "submission-ingress.nginx.inc",
)
MODES = ("CLOSED", "RESTRICTED", "PUBLIC")
MANIFEST = "console-access.json"
SIGNATURE = "console-access.sig"
HEX = re.compile(r"[a-f0-9]{64}")
ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"}


class Refusal(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Refusal(reason)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), "duplicate-json-key")
    return result


def run(*args, stdin=None):
    result = subprocess.run(args, input=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            env=ENV, timeout=30, check=False)
    require(result.returncode == 0, "command-failed")
    require(b"conflicting server name" not in result.stderr, "conflicting-server-name")
    return result.stdout


def directory(path):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022,
            "unsafe-directory")


def read(path, *, immutable=True):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= 256 * 1024,
            "unsafe-file")
    if immutable:
        require(info.st_uid == 0 and not info.st_mode & 0o022, "unsafe-ownership")
    return path.read_bytes()


def json_bytes(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")


def validate_allowlist(data):
    lines = [line.split("#", 1)[0].strip() for line in data.decode("ascii").splitlines()]
    rules = [line for line in lines if line]
    require(rules and rules[-1] == "deny all;", "restricted-allowlist-must-deny-all")
    for rule in rules[:-1]:
        match = re.fullmatch(r"allow ([0-9a-fA-F:.]+(?:/[0-9]+)?);", rule)
        require(match, "invalid-restricted-allowlist")
        require(ipaddress.ip_network(match[1], strict=False).prefixlen > 0, "unrestricted-allowlist")


def manifest(package, commit, mode, reference, alerts, *, immutable=False):
    require(re.fullmatch(r"[a-f0-9]{40}", commit) and mode in MODES
            and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/-]{0,127}", reference)
            and alerts in ("primary", "dedicated"), "invalid-approval")
    files = {name: read(package / name, immutable=immutable) for name in FILES}
    validate_allowlist(files["console-allowlist.conf"])
    return {"format": "cloudpilot-console-access-v1", "toolkit_commit": commit, "mode": mode,
            "reference": reference, "alerts": alerts, "files": {name: digest(value) for name, value in files.items()}}


def verify_package(package, public, signer, approved):
    require(HEX.fullmatch(signer) and HEX.fullmatch(approved), "invalid-pin")
    directory(package.parent)
    directory(package)
    require(set(os.listdir(package)) == set(FILES) | {MANIFEST, SIGNATURE}, "unexpected-package-files")
    raw = read(package / MANIFEST)
    require(digest(raw) == approved and digest(read(public)) == signer, "approval-or-signer-mismatch")
    read(package / SIGNATURE)
    run("openssl", "dgst", "-sha256", "-verify", str(public), "-signature", str(package / SIGNATURE), stdin=raw)
    record = json.loads(raw, object_pairs_hook=unique)
    expected = manifest(package, record["toolkit_commit"], record["mode"], record["reference"], record["alerts"], immutable=True)
    require(record == expected, "package-checksum-mismatch")
    return record


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


@contextmanager
def transaction_lock():
    import fcntl  # Linux activation only. Offline manifest creation also works on Windows.

    fd = os.open(LOCK, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def atomic_write(path, data, mode=0o644):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as file:
        temporary = Path(file.name)
        try:
            os.fchmod(file.fileno(), mode)
            file.write(data)
            file.flush()
            os.fsync(file.fileno())
            os.replace(temporary, path)
            sync_directory(path.parent)
        finally:
            temporary.unlink(missing_ok=True)


def pointer(target):
    current = ROOT / "current"
    if target is None:
        current.unlink(missing_ok=True)
    else:
        with tempfile.TemporaryDirectory(dir=ROOT) as temporary:
            link = Path(temporary) / "current"
            link.symlink_to(target)
            os.replace(link, current)
    sync_directory(ROOT)


def render(package, record):
    current_prefix = str(ROOT / "current") + "/"
    mode = record["mode"]
    access = "access-" + mode.lower() + ".conf"
    if mode == "RESTRICTED" and record["alerts"] == "dedicated":
        access = "access-restricted-alerts.conf"
    rendered = {}
    for name in FILES:
        if name.endswith(".conf") and name != "cloudpilot-site.conf":
            contents = read(package / name)
            for dependency in FILES:
                contents = contents.replace((PREFIX + dependency).encode(), (current_prefix + dependency).encode())
            rendered[name] = contents
    selected = rendered[access]
    if mode == "PUBLIC" and record["alerts"] == "dedicated":
        start = selected.index(b'location ~ "^/api/v1/alerts/')
        end = selected.index(b"\n}", start)
        selected = selected[:start] + selected[start:end].replace(b"127.0.0.1:8101", b"127.0.0.1:8102") + selected[end:]
    rendered["access.conf"] = selected
    rendered["submission-ingress.nginx.inc"] = read(package / "submission-ingress.nginx.inc")
    site = read(package / "cloudpilot-site.conf")
    original = b"include /etc/nginx/cloudpilot/access-closed.conf;"
    require(site.count(original) == 1, "invalid-site-template")
    rendered["site.conf"] = site.replace(original, (
        f"include {current_prefix}submission-ingress.nginx.inc;\n    include {current_prefix}access.conf;"
    ).encode())
    return rendered


def integrations():
    rates = f"include {ROOT}/current/console-rate-limits.conf;\n".encode()
    drop_in = (f"[Service]\nExecStartPre=/usr/bin/python3 -I {MANAGER} verify-live\n"
               f"ExecReload=\nExecReload=/usr/bin/python3 -I {MANAGER} verify-live\n"
               "ExecReload=/usr/sbin/nginx -s reload\n").encode()
    return rates, drop_in


def trusted_state():
    directory(ROOT.parent)
    directory(ROOT)
    directory(ROOT / "generations")
    state = json.loads(read(ROOT / "trust.json"), object_pairs_hook=unique)
    require(set(state) == {"signer", "site", "original_site"} and HEX.fullmatch(state["signer"])
            and HEX.fullmatch(state["original_site"]), "invalid-trust-state")
    site = Path(state["site"])
    require(site.is_absolute() and site.parent in SITE_DIRS,
            "invalid-site-location")
    directory(site.parent)
    require(digest(read(ROOT / "signing.pub")) == state["signer"], "trusted-signer-changed")
    require(digest(read(ROOT / "site.previous")) == state["original_site"], "original-site-changed")
    return state, site


def active_generation():
    target = os.readlink(ROOT / "current")
    require(re.fullmatch(r"generations/[a-f0-9]{64}", target), "invalid-access-pointer")
    generation = ROOT / target
    directory(generation)
    return target, generation


def verify_live():
    state, site = trusted_state()
    _, generation = active_generation()
    package = generation / "package"
    record = verify_package(package, ROOT / "signing.pub", state["signer"], generation.name)
    rendered = render(package, record)
    require(set(os.listdir(generation)) == set(rendered) | {"package"}, "unexpected-generation-files")
    for name, contents in rendered.items():
        require(read(generation / name) == contents, "rendered-configuration-changed")
    rates, drop_in = integrations()
    require(read(site) == rendered["site.conf"] and read(RATES) == rates and read(DROP_IN) == drop_in
            and read(MANAGER) == read(package / "cloudpilot-console-access.py"), "installed-console-configuration-changed")
    # -T validates the complete configuration and proves the managed files are included.
    config = run("nginx", "-T")
    uncommented = re.sub(rb"(?m)#.*$", b"", config)
    require(not re.search(rb"\b(?:set_real_ip_from|real_ip_header)\s", uncommented), "unapproved-real-ip-rewrite")
    for path in (RATES, ROOT / "current/access.conf", ROOT / "current/submission-ingress.nginx.inc"):
        require(f"# configuration file {path}:".encode() in config, "managed-include-not-loaded")
    require(rendered["site.conf"].rstrip() in config, "managed-site-not-loaded")
    return record


def stage(package, record, approved):
    destination = ROOT / "generations" / approved
    if destination.exists() or destination.is_symlink():
        directory(destination)
        require(verify_package(destination / "package", ROOT / "signing.pub", trusted_state()[0]["signer"], approved) == record,
                "generation-conflict")
        return destination
    with tempfile.TemporaryDirectory(dir=destination.parent) as temporary:
        staging = Path(temporary)
        os.chmod(staging, 0o755)
        (staging / "package").mkdir(mode=0o755)
        for name in (*FILES, MANIFEST, SIGNATURE):
            atomic_write(staging / "package" / name, read(package / name))
        for name, contents in render(staging / "package", record).items():
            atomic_write(staging / name, contents)
        os.rename(staging, destination)
        sync_directory(destination.parent)
    return destination


def activate(package, public, signer, approved, site, previous_site_sha256):
    record = verify_package(package, public, signer, approved)
    require(read(MANAGER) == read(package / "cloudpilot-console-access.py"), "manager-version-mismatch")
    with transaction_lock():
        if not ROOT.exists():
            require(site is not None and previous_site_sha256 and HEX.fullmatch(previous_site_sha256), "bootstrap-pin-required")
            require(site.parent in SITE_DIRS, "invalid-site-location")
            directory(site.parent)
            directory(ROOT.parent)
            original = read(site)
            require(digest(original) == previous_site_sha256, "original-site-pin-mismatch")
            require(len(re.findall(rb"\bserver\s*\{", original)) == 1 and b"getcloudpilot.in" in original,
                    "bootstrap-requires-dedicated-https-vhost")
            require(not RATES.exists() and not RATES.is_symlink() and not DROP_IN.exists() and not DROP_IN.is_symlink(),
                    "unexpected-existing-integration")
            ROOT.mkdir(mode=0o755)
            (ROOT / "generations").mkdir(mode=0o755)
            sync_directory(ROOT.parent)
            atomic_write(ROOT / "signing.pub", read(public))
            atomic_write(ROOT / "site.previous", original, 0o600)
            atomic_write(ROOT / "trust.json", json_bytes(dict(signer=signer, site=str(site), original_site=previous_site_sha256)), 0o600)
        state, installed_site = trusted_state()
        require(state["signer"] == signer and (site is None or site == installed_site), "trust-or-site-changed")
        bootstrap = not (ROOT / "current").is_symlink()
        previous = None
        if bootstrap:
            require(not (ROOT / "current").exists() and read(installed_site) == read(ROOT / "site.previous")
                    and not RATES.exists() and not RATES.is_symlink() and not DROP_IN.exists() and not DROP_IN.is_symlink(),
                    "incomplete-bootstrap")
        else:
            verify_live()
            previous, _ = active_generation()
        generation = stage(package, record, approved)
        require(set(os.listdir(generation)) == set(render(generation / "package", record)) | {"package"}, "invalid-generation")
        try:
            pointer(f"generations/{approved}")
            if bootstrap:
                rates, drop_in = integrations()
                directory(RATES.parent)
                DROP_IN.parent.mkdir(mode=0o755, exist_ok=True)
                directory(DROP_IN.parent)
                atomic_write(RATES, rates)
                atomic_write(DROP_IN, drop_in)
                atomic_write(installed_site, read(generation / "site.conf"))
                run("systemctl", "daemon-reload")
            verify_live()
            run("nginx", "-t")
            run("systemctl", "reload", "nginx")
            run("systemctl", "is-active", "--quiet", "nginx")
            verify_live()
        except (Refusal, OSError, ValueError, KeyError, subprocess.SubprocessError):
            pointer(previous)
            if bootstrap:
                atomic_write(installed_site, read(ROOT / "site.previous"))
                RATES.unlink(missing_ok=True)
                DROP_IN.unlink(missing_ok=True)
                sync_directory(RATES.parent)
                if DROP_IN.parent.exists():
                    sync_directory(DROP_IN.parent)
                run("systemctl", "daemon-reload")
            else:
                verify_live()
            run("nginx", "-t")
            run("systemctl", "reload", "nginx")
            raise Refusal("activation-failed-previous-configuration-restored") from None
        return record


def main():
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="action", required=True)
    create = commands.add_parser("manifest")
    create.add_argument("package", type=Path)
    create.add_argument("commit")
    create.add_argument("mode", choices=MODES)
    create.add_argument("reference")
    create.add_argument("--alerts", choices=("primary", "dedicated"), default="primary")
    for action in ("verify-package", "activate"):
        command = commands.add_parser(action)
        command.add_argument("package", type=Path)
        command.add_argument("public", type=Path)
        command.add_argument("signer")
        command.add_argument("approved")
        if action == "activate":
            command.add_argument("--site", type=Path)
            command.add_argument("--previous-site-sha256")
    commands.add_parser("verify-live")
    args = parser.parse_args()
    try:
        if args.action == "manifest":
            print(json_bytes(manifest(args.package, args.commit, args.mode, args.reference, args.alerts)).decode().strip())
            return 0
        require(getattr(os, "geteuid", lambda: -1)() == 0, "root-required")
        if args.action == "verify-live":
            record = verify_live()
        elif args.action == "activate":
            record = activate(args.package, args.public, args.signer, args.approved, args.site, args.previous_site_sha256)
        else:
            record = verify_package(args.package, args.public, args.signer, args.approved)
        print(f"PASS [console-access {record['mode']} {record['toolkit_commit']}]")
        return 0
    except Refusal as error:
        print(f"NO-GO [console-access {error}]")
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        print("NO-GO [console-access verification-unavailable]")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
