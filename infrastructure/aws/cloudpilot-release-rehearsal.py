"""Drive the unmodified runner and observe real disposable VM state."""
import importlib.util
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import subprocess
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

OLD = Path("/home/ubuntu/CloudPilot")
NEW = Path("/home/ubuntu/cloudpilot-releases/0a4afa1")
STATE = Path("/var/lib/cloudpilot-release-0a4afa1")
INPUTS = Path("/etc/cloudpilot/release-0a4afa1")
UNITS = tuple(f"cloudpilot-{role}.service" for role in ("api", "web", "worker"))
APPROVALS = {
    "RELEASE-0a4afa1-REVIEWED", "DRAIN-0a4afa1-VERIFIED", "DEPLOY-0a4afa1",
    "HEALTH-0a4afa1-VERIFIED", "ROLLBACK-DRAIN-0a4afa1-VERIFIED",
    "ROLLBACK-0a4afa1-TO-b41e226", "OLD-HEALTH-VERIFIED",
}


def command(*argv, env=None, ok=True):
    result = subprocess.run(argv, text=True, capture_output=True, timeout=180,
                            env=dict(os.environ, **(env or {})), check=False)
    if ok and result.returncode:
        verdict = re.search(r"NO-GO \[[a-z0-9-]+\]", result.stdout + result.stderr)
        raise RuntimeError(f"Fixture command failed: {argv[0]} ({result.returncode})"
                           + (f": {verdict.group()}" if verdict else ""))
    return result


def eventually(check):
    for _ in range(45):
        try:
            if check():
                return
        except (OSError, URLError):
            pass
        time.sleep(1)
    raise RuntimeError("Fixture readiness deadline expired")


def prop(unit, key):
    return command("systemctl", "show", "--value", "-p", key, unit).stdout.strip()


def response(url, body=None, cookie=None):
    headers = {"Origin": "http://localhost:3100"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    if cookie:
        headers["Cookie"] = cookie
    request = Request(url, data=json.dumps(body).encode() if body is not None else None, headers=headers)
    try:
        return urlopen(request, timeout=4)
    except HTTPError as error:
        return error


def ready(root):
    assert all(prop(unit, "WorkingDirectory") == str(root) and prop(unit, "ActiveState") == "active"
               for unit in UNITS)
    for url in ("http://127.0.0.1:8000/api/v1/health/ready", "http://127.0.0.1:3000/login"):
        eventually(lambda: response(url).status == 200)
    invocation = prop(UNITS[-1], "InvocationID")
    eventually(lambda: "CloudPilot worker startup completed" in
               command("journalctl", "--no-pager", "-o", "cat", f"_SYSTEMD_INVOCATION_ID={invocation}").stdout)


def smoke(root, scratch):
    ready(root)
    if root == NEW:
        assert b"Deploy smarter. Monitor better." in response("http://127.0.0.1:3000/signup").read()
        assert response("http://127.0.0.1:3000/assistant-preview").status == 404
    base = "http://127.0.0.1:8000/api/v1/auth"
    target_account = scratch / "target-account"
    reused = root == OLD and target_account.exists()
    address = target_account.read_text() if reused else f"rehearsal-{time.time_ns()}@example.test"
    credentials = {"email": address, "password": "Disposable1234"}
    if not reused:
        assert response(f"{base}/register", dict(credentials, name="Release fixture")).status == 201
    with response(f"{base}/login", credentials) as login:
        assert login.status == 200
        assert login.headers["Access-Control-Allow-Credentials"] == "true"
        session = next(value for value in login.headers.get_all("Set-Cookie") if value.startswith("cloudpilot_session="))
        assert all(attribute in session for attribute in ("HttpOnly", "Secure", "SameSite=Lax"))
    with response(f"{base}/me", cookie=session.split(";", 1)[0]) as me:
        assert me.status == 200 and json.load(me)["data"]["email"] == address
    if root == NEW:
        target_account.write_text(address)
    print(f"Authenticated smoke and worker readiness passed for {root.name}", flush=True)


def psql(user, password, sql, ok=True):
    return command("psql", "-XwqAt", "-h", "127.0.0.1", "-p", "55432", "-U", user,
                   "-d", "fixture", "-v", "ON_ERROR_STOP=1", "-c", sql,
                   env={"PGPASSWORD": password, "PGCONNECT_TIMEOUT": "3"}, ok=ok)


def prove_containment():
    assert psql("fixture_producer", "fixture-producer", "INSERT INTO public.rehearsal_writer VALUES (2)", ok=False).returncode
    result = command("redis-cli", "-p", "56379", "--user", "fixture_producer", "PING",
                     env={"REDISCLI_AUTH": "fixture-producer"}, ok=False)
    assert "PONG" not in result.stdout and "WRONGPASS" in result.stderr + result.stdout
    assert "NOAUTH" in command("redis-cli", "-p", "56379", "PING", ok=False).stdout
    assert psql("postgres", "fixture-admin", "SELECT count(*) FROM public.rehearsal_writer").stdout.strip() == "1"
    assert command("runuser", "-u", "rehearsal-producer", "--", "curl", "-q", "--noproxy", "*",
                   "--max-time", "2", "-fsS", "http://127.0.0.1:8000/api/v1/health/ready", ok=False).returncode == 7
    # Only loopback has fixture application listeners.
    sockets = command("ss", "-Hlt", "( sport = :8000 or sport = :3000 )").stdout
    assert all(re.search(r"\s127\.0\.0\.1:(8000|3000)\s", line) for line in sockets.splitlines())


def fresh_evidence(mode, tool, scratch):
    spec = importlib.util.spec_from_file_location("observer", tool / "cloudpilot-release-evidence.py")
    obs = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(obs)
    directory = obs.evidence_directory()
    if any(directory.iterdir()):
        directory.rename(scratch / f"observed-before-{mode}")
        directory.mkdir(mode=0o700)
    identity = obs.scope_identity()
    ref = f"disposable-{os.environ['GITHUB_RUN_ID']}-{mode}"
    scope = dict(identity, old_sha=obs.OLD, new_sha=obs.NEW, mode=mode, reference=ref,
                 interval_seconds=1, redis_port=56379, redis_db=0, redis_prefix="rehearsal",
                 redis_username="fixture_observer", redis_auth="fixture-observer",
                 expected_workloads=dict.fromkeys(list(obs.DB_TABLES)[:4], 0))
    scope_path = obs.scope_path()
    scope_path.write_text(json.dumps(scope))
    scope_path.chmod(0o600)

    def publish(gate):
        obs.publish(directory, obs.evidence(gate, mode, identity, ref, int(time.time())), identity)

    command("python3", "-I", str(tool / "cloudpilot-release-verify.py"), "verify", str(NEW),
            str(INPUTS / "manifest.json"), str(INPUTS / "manifest.sig"), str(INPUTS / "signing.pub"),
            (INPUTS / "signing.sha256").read_text().strip(), "--immutable",
            "--frontend-origin", "http://localhost:8100")
    publish("release-provenance")
    expected = {"AWS_INVENTORY_ENABLED", "MANUAL_RECOVERY_ENABLED", "AUTO_RECOVERY_ENABLED", "PERSONA_ASSISTANT_READ_ONLY"}
    environment = dict(line.split("=", 1) for line in (INPUTS / "runtime.env").read_text().splitlines())
    assert all(environment[key] == "false" for key in expected)
    for unit in UNITS:
        identity_name = unit.removesuffix(".service")
        assert prop(unit, "User") == identity_name and prop(unit, "Group") == identity_name
        assert prop(unit, "EnvironmentFiles").split()[0] == str(INPUTS / "runtime.env")
        effective_pid = int(prop(unit, "MainPID"))
        if effective_pid:
            live = dict(item.split(b"=", 1) for item in Path(f"/proc/{effective_pid}/environ").read_bytes().split(b"\0") if item)
            assert all(live[key.encode()] == b"false" for key in expected)
        command("runuser", "-u", identity_name, "--", "test", "-r", str(NEW / "package.json"))
        assert command("runuser", "-u", identity_name, "--", "test", "-w", str(NEW), ok=False).returncode == 1
    publish("effective-flags")
    publish("identity-permissions")
    assert psql("fixture_app", "fixture-app", "SELECT NOT pg_is_in_recovery()").stdout.strip() == "t"
    assert command("redis-cli", "-p", "56379", "--user", "fixture_app", "PING",
                   env={"REDISCLI_AUTH": "fixture-app"}).stdout.strip() == "PONG"
    assert all(json.loads(command("docker", "inspect", "--format", "{{json .State.Running}}", name).stdout)
               for name in ("release-fixture-pg", "release-fixture-redis"))
    publish("dependency-health")
    obs.firewall_check(mode)
    publish("metadata-firewall")
    print("Verified live metadata rules, Docker NAT/forwarding, network namespaces and service identities",
          flush=True)
    if mode != "preflight":
        prove_containment()
        publish("submission-barrier")
        for gate in obs.DRAIN:
            obs.collect(mode, gate, True)
    print(f"Scoped {mode} evidence verified and published on the disposable VM", flush=True)


def runner(tool, mode, expected_failure):
    pid, master = pty.fork()
    if pid == 0:
        os.execv("/bin/bash", ["bash", str(tool / "cloudpilot-release.sh"), mode])
    end = time.monotonic() + 600
    output = b""
    sent = set()
    try:
        while time.monotonic() < end:
            if not select.select([master], [], [], 1)[0]:
                continue
            try:
                data = os.read(master, 4096)
            except OSError as error:
                if error.errno != 5:
                    raise
                break
            if not data:
                break
            output += data
            for approval in re.findall(rb"Type ([A-Z0-9a-z-]+) within 300 seconds:", output):
                token = approval.decode()
                if token not in sent:
                    assert token in APPROVALS
                    if token == "HEALTH-0a4afa1-VERIFIED":
                        ready(NEW)
                        if expected_failure == "deploy/confirm-new-runtime":
                            os.kill(pid, signal.SIGTERM)
                            sent.add(token)
                            continue
                    elif token == "OLD-HEALTH-VERIFIED":
                        ready(OLD)
                    os.write(master, approval + b"\n")
                    sent.add(token)
        else:
            raise RuntimeError("Release runner timed out")
    except BaseException:
        os.kill(pid, 15)
        raise
    finally:
        os.close(master)
        _, status = os.waitpid(pid, 0)
        print(output.decode(errors="replace"), end="", flush=True)
    if expected_failure:
        assert os.waitstatus_to_exitcode(status) == 1 and expected_failure.encode() in output
        if expected_failure != "deploy/confirm-new-runtime":
            assert all(prop(unit, "ActiveState") in {"failed", "inactive"} for unit in UNITS)
        assert (STATE / "migration-started").is_file()
        assert (STATE / "migration-verified").is_file() == (expected_failure in {
            "deploy/start cloudpilot-api.service", "deploy/confirm-new-runtime",
        })
    else:
        assert os.waitstatus_to_exitcode(status) == 0


if __name__ == "__main__":
    assert os.geteuid() == 0 and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
    action, tool, scratch = sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3])
    if action.startswith("evidence-"):
        fresh_evidence(action.removeprefix("evidence-"), tool, scratch)
    elif action.startswith("smoke-"):
        smoke(NEW if action == "smoke-target" else OLD, scratch)
    else:
        mode = action.split("-", 1)[0]
        failure = {"deploy-migration-failure": "deploy/migration-apply",
                   "deploy-startup-failure": "deploy/start cloudpilot-api.service",
                   "deploy-interrupted-cutover": "deploy/confirm-new-runtime",
                   "rollback-migration-failure": "rollback/rollback-migration-state"}.get(action)
        runner(tool, mode, failure)
