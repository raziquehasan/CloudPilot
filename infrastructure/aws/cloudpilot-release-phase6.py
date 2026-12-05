#!/usr/bin/env python3
"""Resolve the operator-approved production baseline for an immutable Phase 6 commit."""
import json
import os
from pathlib import Path
import re
import stat
import sys


def phase6_profile(commit, config_root=Path("/etc/cloudpilot")):
    if not re.fullmatch(r"[a-f0-9]{40}", commit):
        raise ValueError("invalid Phase 6 commit")
    tag = f"phase6-{commit}"
    inputs = config_root / f"release-{tag}"
    directory = inputs.lstat()
    if not (stat.S_ISDIR(directory.st_mode) and directory.st_uid == 0 and stat.S_IMODE(directory.st_mode) == 0o700):
        raise ValueError("unsafe Phase 6 inputs")
    with os.fdopen(os.open(inputs / "baseline.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
        info = os.fstat(file.fileno())
        if not (stat.S_ISREG(info.st_mode) and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o600
                and info.st_nlink == 1 and info.st_size <= 1024):
            raise ValueError("unsafe baseline input")
        values = json.load(file, object_pairs_hook=unique)
    if not isinstance(values, dict) or set(values) != {"previous_commit", "previous_root", "api_port", "web_port"}:
        raise ValueError("invalid baseline input")
    previous, root = values["previous_commit"], values["previous_root"]
    if not isinstance(previous, str) or not re.fullmatch(r"[a-f0-9]{40}", previous) or previous == commit:
        raise ValueError("invalid previous commit")
    allowed_roots = {"/home/ubuntu/CloudPilot"} | {f"/home/ubuntu/cloudpilot-releases/{previous[:size]}"
                                                   for size in range(7, 41)}
    if not isinstance(root, str) or root not in allowed_roots:
        raise ValueError("invalid previous release root")
    ports = values["api_port"], values["web_port"]
    if any(type(port) is not int for port in ports) or ports not in {(8000, 3000), (8101, 3101)}:
        raise ValueError("invalid previous console ports")
    return tag, inputs, f"/home/ubuntu/cloudpilot-releases/{commit}", previous, root, *ports


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate baseline key")
    return result


if __name__ == "__main__":
    try:
        if os.geteuid() != 0 or len(sys.argv) != 2:
            raise ValueError("Phase 6 profile requires root and an approved commit")
        print(*phase6_profile(sys.argv[1]), sep="\n")
    except (OSError, ValueError, TypeError):
        sys.exit("NO-GO [phase6-profile]")
