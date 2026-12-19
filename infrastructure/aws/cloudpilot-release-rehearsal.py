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
from urllib.parse import parse_qs, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener, urlopen

OLD = Path("/home/ubuntu/CloudPilot")
PROFILE = os.environ.get("CLOUDPILOT_REHEARSAL_PROFILE")
PHASE6 = PROFILE == "phase6"
CONSOLE = PROFILE in {"console", "phase6"}
COMMIT = os.environ["CLOUDPILOT_REHEARSAL_COMMIT"] if PHASE6 else None
PREVIOUS = os.environ["CLOUDPILOT_REHEARSAL_PREVIOUS"][:7] if PHASE6 else "b41e226"
TAG = f"phase6-{COMMIT}" if PHASE6 else "7403edc" if CONSOLE else "0a4afa1"
NEW = Path(f"/home/ubuntu/cloudpilot-releases/{COMMIT or TAG}")
STATE = Path(f"/var/lib/cloudpilot-release-{TAG}")
INPUTS = Path(f"/etc/cloudpilot/release-{TAG}")
UNITS = tuple(f"cloudpilot-{role}.service" for role in ("api", "web", "worker"))
APPROVALS = {
    f"RELEASE-{TAG}-REVIEWED", f"DRAIN-{TAG}-VERIFIED", f"DEPLOY-{TAG}",
    f"HEALTH-{TAG}-VERIFIED", f"ROLLBACK-DRAIN-{TAG}-VERIFIED",
    f"ROLLBACK-{TAG}-TO-{PREVIOUS}", f"RESUME-{TAG}-VERIFIED", "OLD-HEALTH-VERIFIED",
    f"RECOVER-MIGRATION-{TAG}",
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


def response(url, body=None, cookie=None, origin=None):
    headers = {}
    if origin is not None:
        headers["Origin"] = origin
    if body is not None:
        headers["Content-Type"] = "application/json"
    if cookie:
        headers["Cookie"] = cookie
    request = Request(url, data=json.dumps(body).encode() if body is not None else None, headers=headers)
    try:
        return urlopen(request, timeout=4)
    except HTTPError as error:
        return error


def ready(root, worker_stopped=False):
    def healthy(url):
        with response(url) as result:
            return result.status == 200

    assert all(prop(unit, "WorkingDirectory") == str(root)
               and prop(unit, "ActiveState") == ("inactive" if worker_stopped and unit == UNITS[-1] else "active")
               for unit in UNITS)
    api, web = (8101, 3101) if CONSOLE and root == NEW else (8000, 3000)
    for url in (f"http://127.0.0.1:{api}/api/v1/health/ready", f"http://127.0.0.1:{web}/login"):
        eventually(lambda: healthy(url))
    invocation = prop(UNITS[-1], "InvocationID")

    def worker_booted():
        journal = command("journalctl", "--no-pager", "-o", "cat",
                          f"_SYSTEMD_INVOCATION_ID={invocation}").stdout
        # Workers predating the sealed-maintenance lifecycle announce
        # "startup completed"; newer workers always announce their
        # supervision state once, in either phase.
        return ("CloudPilot worker startup completed" in journal
                or "Worker maintenance supervision state" in journal)

    if worker_stopped:
        assert prop(UNITS[-1], "MainPID") == "0"
    else:
        eventually(worker_booted)
    if PHASE6 and root == NEW:
        result = command("runuser", "-u", "www-data", "--", "curl", "-q", "--noproxy", "*", "--max-time", "3",
                         "--unix-socket", "/run/cloudpilot-hosting/edge.sock", "-s", "-o", "/dev/null",
                         "-w", "%{http_code}", "http://localhost/healthcheck")
        assert result.stdout == "421"


def smoke(root, scratch):
    ready(root, worker_stopped=PHASE6 and root == OLD and (STATE / "rollback-verified").is_file())
    console_target = CONSOLE and root == NEW
    api, web = (8101, 3101) if console_target else (8000, 3000)
    origin = "https://getcloudpilot.in" if console_target else "http://localhost:3100"
    if root == NEW:
        assert b"Deploy smarter. Monitor better." in response(f"http://127.0.0.1:{web}/signup").read()
        assert response(f"http://127.0.0.1:{web}/assistant-preview").status == 404
    base = f"http://127.0.0.1:{api}/api/v1/auth"
    if console_target:
        health = f"http://127.0.0.1:{api}/api/v1/health/ready"
        with response(health, origin="http://localhost:3100") as forbidden:
            assert forbidden.status == 403 and json.load(forbidden)["error"]["code"] == "CORS_ORIGIN_FORBIDDEN"

        class LocalRedirect(HTTPRedirectHandler):
            def redirect_request(self, *_args):
                return None

        try:
            with build_opener(LocalRedirect).open(f"{base}/github/start", timeout=4):
                raise AssertionError("GitHub authorization redirect missing")
        except HTTPError as result:
            location = urlsplit(result.headers["Location"])
            params = parse_qs(location.query)
            assert result.code == 302 and location.netloc == "github.com" and location.scheme == "https"
            assert params["redirect_uri"] == [f"{origin}/api/v1/auth/github/callback"]
            assert params["code_challenge_method"] == ["S256"]
            assert any(value.startswith("__Host-cloudpilot_oauth_state=") and "Secure" in value
                       for value in result.headers.get_all("Set-Cookie"))
    target_account = scratch / "target-account"
    reused = root == OLD and target_account.exists()
    address = target_account.read_text() if reused else f"rehearsal-{time.time_ns()}@example.test"
    credentials = {"email": address, "password": "Disposable1234"}
    if not reused:
        assert response(f"{base}/register", dict(credentials, name="Release fixture"), origin=origin).status == 201
    with response(f"{base}/login", credentials, origin=origin) as login:
        assert login.status == 200
        assert login.headers["Access-Control-Allow-Origin"] == origin
        assert login.headers["Access-Control-Allow-Credentials"] == "true"
        cookie_name = "__Host-cloudpilot_session=" if console_target else "cloudpilot_session="
        session = next(value for value in login.headers.get_all("Set-Cookie") if value.startswith(cookie_name))
        assert all(attribute in session for attribute in ("HttpOnly", "Secure", "SameSite=Lax"))
    with response(f"{base}/me", cookie=session.split(";", 1)[0], origin=origin) as me:
        assert me.status == 200 and json.load(me)["data"]["email"] == address
    if root == NEW:
        target_account.write_text(address)
    if PHASE6 and root == NEW:
        with response(f"{base}/session", cookie=session.split(";", 1)[0], origin=origin) as check:
            assert check.status == 204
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
    for port in (8000, 8101):
        assert command("runuser", "-u", "rehearsal-producer", "--", "curl", "-q", "--noproxy", "*",
                       "--max-time", "2", "-fsS", f"http://127.0.0.1:{port}/api/v1/health/ready", ok=False).returncode == 7
    # Only loopback has fixture application listeners.
    sockets = command("ss", "-Hlt", "( sport = :8000 or sport = :3000 or sport = :8101 or sport = :3101 )").stdout
    assert all(re.search(r"\s127\.0\.0\.1:(8000|3000|8101|3101)\s", line) for line in sockets.splitlines())


def fresh_evidence(mode, tool, scratch):
    spec = importlib.util.spec_from_file_location("observer", tool / "cloudpilot-release-evidence.py")
    obs = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(obs)
    if PHASE6:
        obs.select_phase6(COMMIT)
    elif CONSOLE:
        obs.select_console()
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
    if CONSOLE:
        scope["approved_repositories"] = ["owner/pilot"] if PHASE6 else []
        scope["dependency_containers"] = {kind: command("docker", "inspect", "--format", "{{.Id}}", name).stdout.strip()
                                          for kind, name in (("postgres", "release-fixture-pg"), ("redis", "release-fixture-redis"))}
    if PHASE6:
        scope["retained_runtimes"] = []
    if os.environ.get("CLOUDPILOT_REHEARSAL_SCENARIO") == "stopped-worker":
        assert psql("fixture_observer", "fixture-observer",
                    "SELECT NOT open AND sealed FROM public.maintenance_admission CROSS JOIN public.submission_fence"
                    ).stdout.strip() == "t"
        assert psql("fixture_observer", "fixture-observer", """
SELECT count(*) FROM pg_trigger
WHERE tgenabled = 'A' AND tgfoid IN ('public.cloudpilot_guard_submission()'::regprocedure,
                                     'public.cloudpilot_require_unsealed()'::regprocedure)
""").stdout.strip() == "16"
        denial = command("redis-cli", "-p", "56379", "--user", "fixture_admin",
                         "ACL", "DRYRUN", "fixture_app", "LPUSH", "rehearsal:diagnostic:wait", "fixture",
                         env={"REDISCLI_AUTH": "fixture-redis-admin"})
        assert "no permissions" in denial.stdout.lower() and "OK" not in denial.stdout
        if mode in {"preflight", "deploy"}:
            assert prop(UNITS[-1], "ActiveState") == "inactive" and prop(UNITS[-1], "MainPID") == "0"
            scope["previous_worker_stopped"] = True
            fingerprint = command("ssh-keygen", "-lf",
                                  "/home/ubuntu/.ssh/cloudpilot-execution-known-hosts").stdout.split()[1]
            scope["backend_transport"] = {
                "topology": "ssh-tunnel", "unit": "cloudpilot-execution-tunnel.service",
                "listen": "127.0.0.1", "local_port": 18094,
                "destination": "cloudpilot-tunnel@127.0.0.1",
                "remote_listen": "127.0.0.1", "remote_port": 18099,
                "identity_file": "/home/ubuntu/.ssh/cloudpilot-execution-tunnel",
                "known_hosts": "/home/ubuntu/.ssh/cloudpilot-execution-known-hosts",
                "host_key_sha256": fingerprint, "upstream_port": 18090}
    scope_path = obs.scope_path()
    scope_path.write_text(json.dumps(scope))
    scope_path.chmod(0o600)
    binding = obs.evidence_binding(mode, scope)

    def publish(gate):
        obs.publish(directory, obs.evidence(gate, mode, identity, ref, int(time.time()), binding), identity, binding)

    profile = ["--console-release-id", (INPUTS / "console-release-id").read_text().strip()] if CONSOLE else []
    command("python3", "-I", str(tool / "cloudpilot-release-verify.py"), "verify", str(NEW),
            str(INPUTS / "manifest.json"), str(INPUTS / "manifest.sig"), str(INPUTS / "signing.pub"),
            (INPUTS / "signing.sha256").read_text().strip(), "--immutable",
            "--frontend-origin", (INPUTS / "frontend-origin").read_text().strip(), *profile)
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
    if CONSOLE:
        obs.collect(mode, "effective-flags", True)
    else:
        publish("effective-flags")
    publish("identity-permissions")
    assert psql("fixture_app", "fixture-app", "SELECT NOT pg_is_in_recovery()").stdout.strip() == "t"
    assert command("redis-cli", "-p", "56379", "--user", "fixture_app", "PING",
                   env={"REDISCLI_AUTH": "fixture-app"}).stdout.strip() == "PONG"
    assert all(json.loads(command("docker", "inspect", "--format", "{{json .State.Running}}", name).stdout)
               for name in ("release-fixture-pg", "release-fixture-redis"))
    if CONSOLE:
        for gate in ("dependency-health", "metadata-firewall"):
            obs.collect(mode, gate, True)
    else:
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


def runner(tool, mode, expected_failure, arguments=()):
    # GitHub-hosted VMs can start unrelated systemd jobs between fixture steps.
    # Wait for the fixture baseline while keeping the runner's own gate intact.
    eventually(lambda: command("systemctl", "list-jobs", "--no-legend", "--plain").stdout.strip()
               in {"", "No jobs running."})
    pid, master = pty.fork()
    if pid == 0:
        options = ["--phase6", COMMIT] if PHASE6 else ["--console"] if CONSOLE else []
        os.execv("/bin/bash", ["bash", str(tool / "cloudpilot-release.sh"), *options, mode, *arguments])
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
            for approval in re.findall(rb"Type ([A-Z0-9a-z-]+|approve submission-barrier [A-Za-z0-9._-]+) within 300 seconds:", output):
                token = approval.decode()
                if token not in sent:
                    if token.startswith("approve submission-barrier "):
                        assert PHASE6
                        scope = Path(f"/etc/cloudpilot/release-rehearsal-{os.environ['GITHUB_RUN_ID']}-observers.json")
                        assert token == "approve submission-barrier " + json.loads(scope.read_bytes())["reference"]
                        if expected_failure == "deploy/evidence-refresh":
                            assert (STATE / "prepared").is_file()
                            assert not (STATE / "interruption-started").exists()
                            approval = b"refuse fixture authorization"
                    else:
                        assert token in APPROVALS
                    if token == f"DEPLOY-{TAG}" and expected_failure == "deploy/evidence-refresh":
                        # Let the actual clock expire the initially published short-lived records.
                        # The follow-up run must obtain its own evidence in the real runner.
                        time.sleep(125)
                        directory = Path(f"/var/lib/cloudpilot-release-rehearsal-evidence-{os.environ['GITHUB_RUN_ID']}")
                        record = json.loads((directory / "submission-barrier.json").read_bytes())
                        age = time.time() - record["observed_at"]
                        assert age > 120
                        print(f"Prepublished submission-barrier evidence is {age:.1f}s old", flush=True)
                    if token == f"HEALTH-{TAG}-VERIFIED":
                        ready(NEW)
                        if expected_failure == "deploy/confirm-new-runtime":
                            os.kill(pid, signal.SIGTERM)
                            sent.add(token)
                            continue
                    elif token == "OLD-HEALTH-VERIFIED":
                        ready(OLD, worker_stopped=PHASE6)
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
        if expected_failure in {"deploy/workload-nginx-configuration", "deploy/evidence-refresh"}:
            if expected_failure == "deploy/evidence-refresh":
                assert (STATE / "prepared").is_file()
                assert not (STATE / "interruption-started").exists()
                assert not (STATE / "migration-started").exists()
                assert b"operator-attestation-not-confirmed" in output
            else:
                assert not STATE.exists()
            ready(OLD)
            return
        if expected_failure not in {"deploy/confirm-new-runtime", "deploy/workload-gateway"}:
            assert all(prop(unit, "ActiveState") in {"failed", "inactive"} for unit in UNITS)
        assert (STATE / "migration-started").is_file()
        assert (STATE / "migration-verified").is_file() == (expected_failure in {
            "deploy/start cloudpilot-api.service", "deploy/confirm-new-runtime", "deploy/workload-gateway",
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
    elif action == "authorize-trust-rotation":
        approval = (scratch / "rotation.approval").read_text().strip()
        APPROVALS.add(f"ROTATE-{TAG}-{approval}")
        runner(tool, action, None, (str(scratch / "rotation-package"), approval))
    elif action == "recover-migration":
        runner(tool, action, None)
    else:
        mode = action.split("-", 1)[0]
        failure = {"deploy-migration-failure": "deploy/migration-apply",
                   "deploy-expired-approval": "deploy/evidence-refresh",
                   "deploy-trust-rotation": "deploy/migration-apply",
                   "deploy-legacy-recovery": "deploy/migration-apply",
                   "deploy-startup-failure": "deploy/start cloudpilot-api.service",
                   "deploy-interrupted-cutover": "deploy/confirm-new-runtime",
                   "deploy-stopped-worker": "deploy/confirm-new-runtime",
                   "deploy-gateway-failure": "deploy/workload-gateway",
                   "deploy-nginx-failure": "deploy/workload-nginx-configuration",
                   "rollback-migration-failure": "rollback/rollback-migration-state"}.get(action)
        runner(tool, mode, failure)
