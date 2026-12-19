#!/usr/bin/python3
"""Record the systemd Docker invocation and its authorized shutdown boundary."""
import datetime
import json
import os
from pathlib import Path
import re
import subprocess
import stat
import sys
import tempfile


def timestamp():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def running_cohort():
    # Capture the live managed cohort while Docker still answers. Only these
    # exact startup identities can be attributed to the ensuing shutdown.
    containers = {}
    try:
        docker = ["/usr/bin/docker", "--host", "unix:///var/run/docker.sock"]
        ids = subprocess.check_output(docker + ["ps", "--no-trunc", "--filter", "label=cloudpilot.managed=true",
                                               "--format", "{{.ID}}"], timeout=5, text=True).splitlines()
        if len(ids) > 1000 or any(not re.fullmatch(r"[0-9a-f]{64}", item) for item in ids):
            raise ValueError("unbounded shutdown cohort")
        if ids:
            rows = subprocess.check_output(docker + ["inspect", "--format", "{{.Id}} {{.State.StartedAt}} {{.State.Running}}", *ids],
                                           timeout=10, text=True).splitlines()
            for row in rows:
                identity, started, running = row.split()
                if identity in ids and running == "true":
                    containers[identity] = started
    except (OSError, ValueError, subprocess.SubprocessError):
        return {}
    return containers


def record(root, generation, operation, cohort=None, now=None):
    file = root / "infrastructure-generation.json"
    previous = {}
    try:
        fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "r") as existing:
            info = os.fstat(existing.fileno())
            if stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022 and info.st_size <= 256 * 1024:
                parsed = json.load(existing)
                if isinstance(parsed, dict):
                    previous = parsed
    except (OSError, ValueError):
        pass
    stop = None
    if previous.get("stopping") and previous.get("generation") != generation and not previous.get("starting"):
        if all(key in previous for key in ("generation", "stoppedAt")):
            stop = {"generation": previous["generation"], "at": previous["stoppedAt"], "containers": previous.get("containers", {})}
    if operation == "prepare":
        # Reject observations while the engine is starting, including the gap
        # between its socket becoming reachable and ExecStartPost finishing.
        document = {"generation": generation, "stopping": True, "starting": True, "previousStop": stop}
    elif operation == "stop":
        containers = running_cohort() if cohort is None else cohort
        document = {"generation": generation, "stopping": True, "stoppedAt": now or timestamp(), "containers": containers}
    elif operation == "start":
        if previous.get("generation") == generation and not previous.get("stopping"):
            return
        if previous.get("starting") and previous.get("generation") == generation:
            stop = previous.get("previousStop")
        document = {"generation": generation, "stopping": False, "startedAt": now or timestamp(), "previousStop": stop}
    else:
        raise ValueError("invalid generation operation")
    with tempfile.NamedTemporaryFile(mode="w", dir=root, delete=False) as output:
        json.dump(document, output)
        output.flush()
        os.fsync(output.fileno())
        os.fchmod(output.fileno(), 0o644)
        temporary = output.name
    os.replace(temporary, file)
    fd = os.open(root, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def main():
    root = Path("/var/lib/cloudpilot-isolated/state")
    boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    invocation = os.environ.get("INVOCATION_ID", "")
    if not re.fullmatch(r"[0-9a-f]{32}", invocation):
        raise SystemExit("Docker invocation identity unavailable")
    record(root, f"{boot}:{invocation}", sys.argv[1])


if __name__ == "__main__":
    main()
