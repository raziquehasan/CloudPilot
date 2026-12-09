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


def read_private(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), encoding="ascii") as file:
        info = os.fstat(file.fileno())
        if not (stat.S_ISREG(info.st_mode) and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o600
                and info.st_nlink == 1 and info.st_size <= 16384):
            raise ValueError("unsafe console input")
        return file.read(16385)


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
