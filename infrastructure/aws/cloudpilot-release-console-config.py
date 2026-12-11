#!/usr/bin/env python3
"""Validate the candidate-only systemd environment overlays without printing values."""
import os
from pathlib import Path
import re
import stat
import sys

ORIGIN = "https://getcloudpilot.in"
PIN = "7403edcf92e6aeb40fd39f9ea3f44d0d64864c8e"
API = {
    "NODE_ENV": "production", "PUBLIC_EDGE_ENABLED": "true", "HOST": "127.0.0.1",
    "PORT": "8101", "API_VERSION": "v1", "CORS_ORIGIN": ORIGIN,
    "GITHUB_CALLBACK_URL": f"{ORIGIN}/api/v1/auth/github/callback",
    "GITHUB_INSTALLATION_OAUTH_CALLBACK_URL": f"{ORIGIN}/api/v1/github/installations/authorize/callback",
}
GITHUB = {"GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET",
          "GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_APP_PRIVATE_KEY_PATH"}
WORKLOAD_REQUIRED = {"WORKLOAD_DOMAIN", "WORKLOAD_EDGE_IPV4", "WORKLOAD_AUTO_PUBLISH_SINCE",
                     "WORKLOAD_APPROVED_PROJECTS"}
WORKLOAD_OPTIONAL = {"WORKLOAD_CONTROL_DOMAIN", "WORKLOAD_HEALTH_PATH", "WORKLOAD_HEALTH_STATUS",
                     "WORKLOAD_MULTI_TENANT_ENABLED"}
RATE_LIMIT = {"RATE_LIMIT_WINDOW_MS": (1000, 2147483647), "RATE_LIMIT_MAX": (1, 100000)}

# Approved persistent operational overlays. The manifest lives beside the
# overlay files it approves; every listed path must stay inside that same
# directory, end in .env, and contain only WORKLOAD_* assignments so an
# operational override can never weaken release-controlled security flags.
OPS_MANIFEST = "/etc/cloudpilot/operational-overlays"
OPS_KEY = re.compile(r"WORKLOAD_[A-Z0-9_]+")
OPS_FILE_MAX = 1024 * 1024
OPS_MANIFEST_MAX = 64 * 1024


def _ops_safe(info):
    return (stat.S_ISREG(info.st_mode) and info.st_uid == 0
            and not info.st_mode & 0o022 and info.st_nlink == 1)


def operational_overlays(manifest=OPS_MANIFEST):
    """Approved persistent operational EnvironmentFile paths.

    Returns an empty list when no manifest exists. Any unsafe manifest,
    unsafe listed file, duplicate entry or out-of-root path fails closed.
    """
    try:
        descriptor = os.open(manifest, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return []
    except OSError as error:
        raise ValueError("unsafe operational overlay manifest") from error
    with os.fdopen(descriptor, "rb") as file:
        info = os.fstat(file.fileno())
        if not (_ops_safe(info) and info.st_size <= OPS_MANIFEST_MAX):
            raise ValueError("unsafe operational overlay manifest")
        raw = file.read(OPS_MANIFEST_MAX + 1)
    if len(raw) > OPS_MANIFEST_MAX:
        raise ValueError("oversized operational overlay manifest")
    ops_root = os.path.join(os.path.dirname(os.fspath(manifest)), "")
    if ops_root == "/":
        raise ValueError("unsafe operational overlay root")
    approved = []
    for line in raw.decode("utf-8").splitlines():
        entry = line.strip()
        if not entry or entry.startswith("#"):
            continue
        if not entry.startswith(ops_root):
            raise ValueError("operational overlay outside approved root")
        rest = entry[len(ops_root):]
        if (not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_./-]*\.env", rest)
                or ".." in rest.split("/") or "//" in rest or entry in approved):
            raise ValueError("unapproved operational overlay entry")
        try:
            info = os.lstat(entry)
        except FileNotFoundError:
            raise ValueError("missing operational overlay file")
        if not (_ops_safe(info) and info.st_size <= OPS_FILE_MAX):
            raise ValueError("unsafe operational overlay file")
        approved.append(entry)
    return approved


def operational_assignments(paths):
    """Merged WORKLOAD_* assignments from approved operational overlays.

    Files are applied in the given (systemd) order so the last assignment
    wins, matching EnvironmentFile precedence. Every file must be a safe
    regular file and may only define WORKLOAD_* keys.
    """
    values = {}
    for path in paths:
        try:
            descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            raise ValueError("missing operational overlay file")
        except OSError as error:
            raise ValueError("unsafe operational overlay file") from error
        with os.fdopen(descriptor, "rb") as file:
            info = os.fstat(file.fileno())
            if not (_ops_safe(info) and info.st_size <= OPS_FILE_MAX):
                raise ValueError("unsafe operational overlay file")
            raw = file.read(OPS_FILE_MAX + 1)
        if len(raw) > OPS_FILE_MAX:
            raise ValueError("oversized operational overlay file")
        for key, value in assignments(raw.decode("utf-8")).items():
            if not OPS_KEY.fullmatch(key):
                raise ValueError("operational overlay key outside workload policy")
            values[key] = value
    return values


def read_private(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), encoding="ascii") as file:
        info = os.fstat(file.fileno())
        if not (stat.S_ISREG(info.st_mode) and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o600
                and info.st_nlink == 1 and info.st_size <= 16384):
            raise ValueError("unsafe console input")
        return file.read(16385)


def credential_overlay(role, manifest=OPS_MANIFEST):
    if role not in {"api", "worker"}:
        return None
    return os.path.join(os.path.dirname(os.fspath(manifest)), f"submission-{role}.env")


def approved_unit_overlays(role, phase6, manifest=OPS_MANIFEST):
    approved = operational_overlays(manifest)
    path = credential_overlay(role, manifest) if phase6 else None
    if path is not None and os.path.lexists(path):
        if path in approved:
            raise ValueError("credential overlay cannot be a workload overlay")
        approved.append(path)
    return approved


def unit_overlay_assignments(paths, role, phase6, manifest=OPS_MANIFEST):
    from urllib.parse import urlsplit

    path = credential_overlay(role, manifest) if phase6 else None
    values = operational_assignments([item for item in paths if item != path])
    if path in paths:
        if paths.count(path) != 1:
            raise ValueError("duplicate credential overlay")
        credentials = assignments(read_private(path))
        if set(credentials) != {"DATABASE_URL", "REDIS_URL"}:
            raise ValueError("unexpected credential overlay keys")
        database = urlsplit(credentials["DATABASE_URL"])
        redis = urlsplit(credentials["REDIS_URL"])
        if not (database.scheme in {"postgres", "postgresql"} and database.username == f"cloudpilot_{role}"
                and database.hostname == "127.0.0.1" and database.password and database.path
                and database.query in {"", "schema=public"} and not database.fragment
                and redis.scheme == "redis" and redis.username == f"cloudpilot-{role}"
                and redis.hostname == "127.0.0.1" and redis.password and re.fullmatch(r"/[0-9]+", redis.path)
                and not redis.query and not redis.fragment):
            raise ValueError("unapproved application database or Redis credential")
        values.update(credentials)
    return values


def assignments(text):
    values = {}
    for line in text.splitlines():
        if not line or line.startswith("#"):
            continue
        match = re.fullmatch(r"([A-Za-z_][A-Za-z_0-9]*)=([A-Za-z0-9_.,:/@%+?&=~-]*)", line)
        if not match or match[1] in values:
            raise ValueError("unsupported console environment assignment")
        values[match[1]] = match[2]
    return values


def web_values(release):
    return {"NODE_ENV": "production", "NEXT_PUBLIC_EDGE": "true", "NEXT_PUBLIC_API_URL": ORIGIN,
            "CLOUDPILOT_RELEASE_ID": release, "API_INTERNAL_URL": "http://127.0.0.1:8101",
            "CLOUDPILOT_READINESS_API_PORT": "8101", "PERSONA_PUBLIC_AGENT_ID": "",
            "NEXT_PUBLIC_PERSONA_PUBLIC_AGENT_ID": ""}


def worker_values(directory):
    workload = assignments(read_private(directory / "worker.env"))
    if not (WORKLOAD_REQUIRED <= set(workload) <= WORKLOAD_REQUIRED | WORKLOAD_OPTIONAL
            and all(workload[key] for key in WORKLOAD_REQUIRED)):
        raise ValueError("unexpected workload configuration")
    return workload


ALERTS_FIXED = {
    "NODE_ENV": "production",
    "API_RUNTIME_PROFILE": "alerts",
    "DEDICATED_ALERTS_API_ENABLED": "true",
    "PUBLIC_EDGE_ENABLED": "true",
    "HOST": "127.0.0.1",
    "PORT": "8102",
    "API_VERSION": "v1",
    "CORS_ORIGIN": ORIGIN,
    "ALERT_PERSISTENCE_ENABLED": "true",
    "ALERT_API_ENABLED": "true",
    "ALERT_EVALUATION_ENABLED": "false",
    "DEPLOYMENT_LOGS_ENABLED": "false",
    "AWS_INVENTORY_ENABLED": "false",
    "AUTO_RECOVERY_ENABLED": "false",
    "MANUAL_RECOVERY_ENABLED": "false",
    "REDIS_URL": "redis://127.0.0.1:1",
    "LOG_LEVEL": "info",
}


def validate_alerts(directory):
    from urllib.parse import urlsplit, unquote

    alerts = assignments(
        read_private(directory / "alerts.env")
    )

    required = (
        set(ALERTS_FIXED)
        | set(RATE_LIMIT)
        | {"DATABASE_URL", "AUTH_SECRET"}
    )

    if set(alerts) != required:
        raise ValueError("unexpected Alerts environment keys")

    if any(alerts[key] != value
           for key, value in ALERTS_FIXED.items()):
        raise ValueError("unsafe Alerts runtime configuration")

    if any(
        not re.fullmatch(r"[0-9]{1,10}", alerts[key])
        or not low <= int(alerts[key]) <= high
        for key, (low, high) in RATE_LIMIT.items()
    ):
        raise ValueError("invalid Alerts rate-limit configuration")

    database = urlsplit(alerts["DATABASE_URL"])

    if (
        database.scheme not in ("postgresql", "postgres")
        or database.hostname != "127.0.0.1"
        or database.port != 5433
        or database.username != "cloudpilot_alerts"
        or not database.password
        or database.path != "/cloudpilot"
        or database.query
        or database.fragment
        or not unquote(database.password).strip()
    ):
        raise ValueError("unsafe Alerts database configuration")

    if not re.fullmatch(r"[a-fA-F0-9]{64}", alerts["AUTH_SECRET"]):
        raise ValueError("invalid Alerts authentication secret")

    return alerts


def validate(directory, phase6_commit=None):
    release = read_private(directory / "console-release-id").strip()
    commit = phase6_commit or PIN
    if not re.fullmatch(r"[a-f0-9]{40}", commit) or not re.fullmatch(rf"{commit}-[1-9][0-9]*-[1-9][0-9]*", release):
        raise ValueError("unexpected console release")
    api = assignments(read_private(directory / "api.env"))
    workload = worker_values(directory) if phase6_commit else {}
    rate_keys = set(RATE_LIMIT) if phase6_commit else set()

    isolation = {}

    if phase6_commit:
        isolation_keys = {
            "API_RUNTIME_PROFILE",
            "DEDICATED_ALERTS_API_ENABLED",
        }

        if isolation_keys & set(api):
            isolation = {
                "API_RUNTIME_PROFILE": "primary",
                "DEDICATED_ALERTS_API_ENABLED": "true",
            }

            if any(api.get(key) != value
                   for key, value in isolation.items()):
                raise ValueError("unsafe primary API isolation")

            validate_alerts(directory)

    if (set(api) != set(API) | GITHUB | set(workload) | rate_keys | set(isolation)
            or any(api[key] != value for key, value in (API | workload).items())
            or any(not api[name] or api[name].startswith("replace-with-") for name in GITHUB)
            or not re.fullmatch(r"[1-9][0-9]{0,19}", api["GITHUB_APP_ID"])
            or not re.fullmatch(r"[A-Za-z0-9-]+", api["GITHUB_APP_SLUG"])):
        raise ValueError("unexpected console API configuration")
    if phase6_commit and any(not re.fullmatch(r"[0-9]{1,10}", api[key]) or not low <= int(api[key]) <= high
                            for key, (low, high) in RATE_LIMIT.items()):
        raise ValueError("invalid rate-limit configuration")
    key = Path(api["GITHUB_APP_PRIVATE_KEY_PATH"])
    if not key.is_absolute() or ".." in key.parts or not key.is_relative_to("/etc/cloudpilot"):
        raise ValueError("unsafe GitHub App key path")
    if assignments(read_private(directory / "web.env")) != web_values(release):
        raise ValueError("unexpected console web configuration")
    return api, web_values(release)


if __name__ == "__main__":
    try:
        if len(sys.argv) not in (2, 3):
            raise ValueError("invalid console config invocation")
        validate(Path(sys.argv[1]), sys.argv[2] if len(sys.argv) == 3 else None)
    except (OSError, ValueError, KeyError, IndexError):
        print("NO-GO [console-configuration]", file=sys.stderr)
        sys.exit(1)
