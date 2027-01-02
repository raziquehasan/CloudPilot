#!/usr/bin/env python3
"""Persistent Prometheus configuration lifecycle for CloudPilot monitoring.

The production Prometheus container mounts its whole ``/etc/prometheus``
directory from an operator-managed persistent directory (see
``docker-compose.persistent.yml``). This tool manages that directory:

- ``validate`` checks a candidate directory with ``promtool`` inside the
  pinned Prometheus image, including stub scrape credentials.
- ``deploy`` validates, snapshots the current configuration, installs the
  candidate atomically, reloads Prometheus (SIGHUP) and verifies the loaded
  runtime configuration. Any failure restores the previous snapshot.
- ``rollback`` restores the retained snapshot and verifies it the same way.
- ``verify`` compares the running configuration's scrape jobs with the
  intended directory contents.

The TSDB volume is never touched; reload preserves all historical samples.
"""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request

IMAGE_DEFAULT = "prom/prometheus:v3.13.5"
PROJECT_DEFAULT = "cloudpilot-monitoring"
SERVICE_DEFAULT = "prometheus"
URL_DEFAULT = "http://127.0.0.1:9090"
JOB_NAME = re.compile(r"^\s*-?\s*job_name:\s*([A-Za-z0-9_-]+)\s*$", re.MULTILINE)
CREDENTIAL_FILE = re.compile(r"^\s*credentials_file:\s*(\S+)\s*$", re.MULTILINE)
MANAGED = ("prometheus.yml", "optional")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def run(argv, **kwargs):
    return subprocess.run(argv, check=False, capture_output=True, text=True, timeout=60, **kwargs)


def fetch_json(url):
    with urllib.request.urlopen(url, timeout=10) as response:
        require(response.status == 200, "prometheus status endpoint unavailable")
        return json.loads(response.read().decode("utf-8"))


def config_files(config_dir):
    """Relative paths of the managed configuration files in a directory."""
    root = Path(config_dir)
    require(root.is_dir() and not root.is_symlink(), "config directory missing or unsafe")
    files = []
    main = root / "prometheus.yml"
    require(main.is_file() and not main.is_symlink(), "prometheus.yml missing")
    files.append("prometheus.yml")
    optional = root / "optional"
    if optional.exists():
        require(optional.is_dir() and not optional.is_symlink(), "optional path unsafe")
        for path in sorted(optional.glob("*.yml")):
            require(path.is_file() and not path.is_symlink(), "unsafe optional config file")
            files.append(f"optional/{path.name}")
    return files


def expected_jobs(config_dir):
    jobs = set()
    for relative in config_files(config_dir):
        text = (Path(config_dir) / relative).read_text(encoding="utf-8")
        jobs.update(JOB_NAME.findall(text))
    require(jobs, "no scrape jobs configured")
    return jobs


def credential_paths(config_dir):
    paths = set()
    for relative in config_files(config_dir):
        text = (Path(config_dir) / relative).read_text(encoding="utf-8")
        for match in CREDENTIAL_FILE.findall(text):
            require(match.startswith("/run/secrets/"), "unsupported credentials_file path")
            paths.add(Path(match).name)
    return paths


def validate_candidate(config_dir, image, runner=run):
    """Run promtool against the candidate with stub credentials mounted."""
    files = config_files(config_dir)
    require(files, "empty candidate")
    secrets = credential_paths(config_dir)
    with tempfile.TemporaryDirectory(prefix="cloudpilot-prom-secrets-") as secret_root:
        for name in secrets:
            (Path(secret_root) / name).write_text("validation-stub\n", encoding="ascii")
        result = runner([
            "docker", "run", "--rm",
            "-v", f"{Path(config_dir).resolve()}:/etc/prometheus:ro",
            "-v", f"{secret_root}:/run/secrets:ro",
            image, "promtool", "check", "config", "/etc/prometheus/prometheus.yml",
        ])
    require(result.returncode == 0,
            f"promtool rejected candidate: {(result.stderr or result.stdout).strip()[:400]}")


def loaded_jobs(prometheus_url, fetcher=fetch_json):
    payload = fetcher(prometheus_url.rstrip("/") + "/api/v1/status/config")
    require(payload.get("status") == "success", "prometheus status/config unavailable")
    yaml_text = payload.get("data", {}).get("yaml", "")
    require(isinstance(yaml_text, str) and yaml_text, "empty runtime configuration")
    return set(JOB_NAME.findall(yaml_text))


def find_container(project, service, runner=run):
    result = runner([
        "docker", "ps", "-q",
        "--filter", f"label=com.docker.compose.project={project}",
        "--filter", f"label=com.docker.compose.service={service}",
    ])
    require(result.returncode == 0, "container lookup failed")
    ids = result.stdout.split()
    require(len(ids) == 1, "expected exactly one prometheus container")
    return ids[0]


def reload(container_id, runner=run):
    result = runner(["docker", "kill", "-s", "HUP", container_id])
    require(result.returncode == 0, "prometheus reload signal failed")


def snapshot(source, destination):
    require(Path(source).is_dir(), "nothing to snapshot")
    if Path(destination).exists():
        shutil.rmtree(destination)
    shutil.copytree(source, destination, symlinks=False)


def install_candidate(candidate, config_dir):
    """Install candidate files atomically; remove stale managed files."""
    target = Path(config_dir)
    wanted = set(config_files(candidate))
    for relative in config_files(target):
        if relative not in wanted:
            (target / relative).unlink()
    optional = target / "optional"
    if any(name.startswith("optional/") for name in wanted):
        optional.mkdir(exist_ok=True)
    for relative in sorted(wanted):
        source = Path(candidate) / relative
        destination = target / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as temp:
            temp.write(source.read_bytes())
            temp.flush()
            os.fsync(temp.fileno())
            temp_path = Path(temp.name)
        os.replace(temp_path, destination)


def verify_running(config_dir, prometheus_url, fetcher=fetch_json):
    running = loaded_jobs(prometheus_url, fetcher)
    intended = expected_jobs(config_dir)
    require(running == intended,
            f"loaded scrape jobs {sorted(running)} != intended {sorted(intended)}")


def replace_contents(source, target):
    """Replace the children of target with the children of source.

    The target directory itself is preserved: it is a bind-mount source, so
    deleting and recreating it would silently detach the container's view.
    """
    source, target = Path(source), Path(target)
    require(source.is_dir() and target.is_dir(), "snapshot directories missing")
    for child in target.iterdir():
        if child.is_dir() and not child.is_symlink():
            shutil.rmtree(child)
        else:
            child.unlink()
    for child in source.iterdir():
        if child.is_dir():
            shutil.copytree(child, target / child.name, symlinks=False)
        else:
            shutil.copy2(child, target / child.name)


def deploy(args, runner=run, fetcher=fetch_json):
    candidate = Path(args.candidate)
    config_dir = Path(args.config_dir)
    backup = Path(args.backup_dir)
    validate_candidate(candidate, args.image, runner)
    require(config_dir.is_dir(), "config directory missing")
    snapshot(config_dir, backup)
    install_candidate(candidate, config_dir)
    container = args.container or find_container(args.project, args.service, runner)
    try:
        reload(container, runner)
        verify_running(config_dir, args.prometheus_url, fetcher)
    except Exception:
        # Restore the last validated snapshot and reload again.
        replace_contents(backup, config_dir)
        reload(container, runner)
        raise
    print(f"Deployed Prometheus configuration: {sorted(expected_jobs(config_dir))}")


def rollback(args, runner=run, fetcher=fetch_json):
    config_dir = Path(args.config_dir)
    backup = Path(args.backup_dir)
    require(backup.is_dir(), "no retained configuration snapshot")
    container = args.container or find_container(args.project, args.service, runner)
    replace_contents(backup, config_dir)
    reload(container, runner)
    verify_running(config_dir, args.prometheus_url, fetcher)
    print("Rolled back Prometheus configuration")


def verify(args, fetcher=fetch_json):
    verify_running(Path(args.config_dir), args.prometheus_url, fetcher)
    print("Prometheus runtime configuration matches the persistent directory")


def main(argv=None, *, runner=run, fetcher=fetch_json):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)

    def common(sub):
        sub.add_argument("--backup-dir", type=Path,
                         default=Path("/etc/cloudpilot/monitoring/prometheus.previous"))
        sub.add_argument("--image", default=IMAGE_DEFAULT)
        sub.add_argument("--project", default=PROJECT_DEFAULT)
        sub.add_argument("--service", default=SERVICE_DEFAULT)
        sub.add_argument("--container", default=None)
        sub.add_argument("--prometheus-url", default=URL_DEFAULT)

    deploy_cmd = commands.add_parser("deploy")
    deploy_cmd.add_argument("--config-dir", type=Path, required=True)
    deploy_cmd.add_argument("--candidate", type=Path, required=True)
    common(deploy_cmd)
    rollback_cmd = commands.add_parser("rollback")
    rollback_cmd.add_argument("--config-dir", type=Path, required=True)
    common(rollback_cmd)
    verify_cmd = commands.add_parser("verify")
    verify_cmd.add_argument("--config-dir", type=Path, required=True)
    common(verify_cmd)
    validate_cmd = commands.add_parser("validate")
    validate_cmd.add_argument("--candidate", type=Path, required=True)
    validate_cmd.add_argument("--image", default=IMAGE_DEFAULT)
    args = parser.parse_args(argv)
    try:
        if args.command == "deploy":
            deploy(args, runner, fetcher)
        elif args.command == "rollback":
            rollback(args, runner, fetcher)
        elif args.command == "verify":
            verify(args, fetcher)
        else:
            validate_candidate(args.candidate, args.image, runner)
            print("Candidate configuration valid")
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        raise SystemExit(f"NO-GO [prometheus-config] {error}" if isinstance(error, ValueError)
                         else "NO-GO [prometheus-config] operation failed") from None


if __name__ == "__main__":
    main()
