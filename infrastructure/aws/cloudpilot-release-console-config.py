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


def validate(directory):
    release = read_private(directory / "console-release-id").strip()
    if not re.fullmatch(rf"{PIN}-[1-9][0-9]*-[1-9][0-9]*", release):
        raise ValueError("unexpected console release")
    api = assignments(read_private(directory / "api.env"))
    if (set(api) != set(API) | GITHUB or any(api[key] != value for key, value in API.items())
            or any(not api[name] or api[name].startswith("replace-with-") for name in GITHUB)
            or not re.fullmatch(r"[1-9][0-9]{0,19}", api["GITHUB_APP_ID"])
            or not re.fullmatch(r"[A-Za-z0-9-]+", api["GITHUB_APP_SLUG"])):
        raise ValueError("unexpected console API configuration")
    key = Path(api["GITHUB_APP_PRIVATE_KEY_PATH"])
    if not key.is_absolute() or ".." in key.parts or not key.is_relative_to("/etc/cloudpilot"):
        raise ValueError("unsafe GitHub App key path")
    if assignments(read_private(directory / "web.env")) != web_values(release):
        raise ValueError("unexpected console web configuration")
    return api, web_values(release)


if __name__ == "__main__":
    try:
        validate(Path(sys.argv[1]))
    except (OSError, ValueError, KeyError, IndexError):
        print("NO-GO [console-configuration]", file=sys.stderr)
        sys.exit(1)
