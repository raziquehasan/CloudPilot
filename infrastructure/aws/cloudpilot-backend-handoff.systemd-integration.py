#!/usr/bin/env python3
"""Real systemd, Docker and loopback Nginx handoff on a disposable hosted VM."""
import contextlib
import hashlib
import os
from pathlib import Path
import runpy
import secrets
import socket
import subprocess
import tempfile
import time
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
if (os.geteuid() != 0 or os.getenv("GITHUB_ACTIONS") != "true"
        or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted"):
    raise SystemExit("requires a disposable GitHub-hosted runner")

HTTP_BACKEND = """
const http = require('node:http');
http.createServer((req, res) => {
  if (!['Bearer ' + process.env.BUILD_TOKEN, 'Bearer ' + process.env.RUNTIME_TOKEN].includes(req.headers.authorization)) {
    res.writeHead(401).end(); return;
  }
  res.writeHead(200, {'content-type': 'application/json'});
  res.end(JSON.stringify({status: 'ok', backendId: process.env.BACKEND_ID,
    capabilities: {strongIsolation: true, resourceLimits: true, networkIsolation: true}}));
}).listen(8090, '0.0.0.0');
"""
DOCKER = ("/usr/bin/docker", "--host", "unix:///var/run/docker.sock")


def run(*args):
    return subprocess.check_output(args, timeout=120).decode().strip()


def cleanup(*args):
    subprocess.run(args, timeout=45, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def stop_nginx(process):
    process.terminate()
    process.wait(timeout=5)
    process.stderr.close()


def available(port):
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", port))


def ship(state, action, scope, journal, host):
    auth = {"action": action, "scope": scope, "expires": int(time.time()) + 600,
            "barrier": {"epoch": 2, "reference": "disposable-systemd-fixture"}}
    with journal.locked():
        state["advance"](host, journal, auth)


def main():
    available(18090)
    available(18094)
    state = runpy.run_path(str(HERE / "cloudpilot-backend-handoff.py"))
    globals_ = state["advance"].__globals__
    unit = "cloudpilot-disposable-handoff-" + secrets.token_hex(6) + ".service"
    base = Path("/run/systemd/system") / unit
    dropins = base.with_name(unit + ".d")
    with tempfile.TemporaryDirectory(prefix="cloudpilot-disposable-handoff-") as temp, contextlib.ExitStack() as close:
        root = Path(temp)
        roots = {root / "state-mount", root / "work-mount"}
        for path in roots:
            path.mkdir()
        stage = root / "fences"
        stage.mkdir()
        settings = {
            "UNIT": unit, "BASE": base, "DROPINS": dropins, "SOCKET_CHECK": dropins / "10-socket-readiness.conf",
            "PIN": dropins / "90-cloudpilot-signed-handoff.conf", "ROOTS": roots, "MOUNTS": roots,
            "STATE": root / "journal", "SUBMISSION": stage, "BLOCK": stage / "backend-handoff.blocked",
            "OPEN": stage / "dispatch.open", "INSTALLED": root / "supervisor-guard.py",
        }
        settings["TOOL"] = settings["INSTALLED"]
        close.enter_context(patch.dict(globals_, settings))
        paths = ", ".join(repr(k) + ": " + ("Path(" + repr(str(v)) + ")" if isinstance(v, Path)
                           else "{" + ", ".join("Path(" + repr(str(x)) + ")" for x in sorted(v)) + "}"
                           if isinstance(v, set) else repr(v)) for k, v in settings.items())
        settings["INSTALLED"].write_text(
            "import runpy,sys\nfrom pathlib import Path\n"
            f"mod=runpy.run_path({str(HERE / 'cloudpilot-backend-handoff.py')!r})\n"
            f"mod['main'].__globals__.update({{{paths}}})\n"
            "raise SystemExit(mod['main']())\n")
        image = run(*DOCKER, "image", "inspect", "--format", "{{.Id}}", "node:22-alpine")
        binds = [part for path in sorted(roots) for part in ("--mount", f"type=bind,src={path},dst={path}")]
        names, ids = [], []
        staged_image = "cloudpilot-disposable-staging:" + secrets.token_hex(6)
        run(*DOCKER, "tag", image, staged_image)
        close.callback(cleanup, *DOCKER, "image", "rm", staged_image)
        for _ in range(2):
            name = "cloudpilot-backend-" + secrets.token_hex(6)
            identifier = run(*DOCKER, "create", "--pull", "never", "--name", name, *binds,
                "--publish", "127.0.0.1:18090:8090", "--env", "BACKEND_ID=fixture",
                "--env", "BUILD_TOKEN=" + "b" * 48, "--env", "RUNTIME_TOKEN=" + "r" * 48,
                "--env", "RELEASE_OBSERVER_TOKEN=" + "o" * 48,
                "--memory", "128m", "--security-opt", "no-new-privileges", "--read-only",
                "--restart", "no", "--network", "bridge",
                image, "node", "-e", HTTP_BACKEND)
            close.callback(cleanup, *DOCKER, "rm", "-f", identifier)
            names.append(name)
            ids.append(identifier)

        config = (HERE / "submission-backend.nginx.conf").read_text()
        config = config.replace("@PRIVATE_ADDRESS@", "127.0.0.1").replace("@DISPATCH_PORT@", "18094")
        config = config.replace("@UPSTREAM_PORT@", "18090").replace("/var/lib/cloudpilot-submission", str(stage))
        config_path = root / "nginx.conf"
        config_path.write_text(f"master_process off;\ndaemon off;\npid {root}/nginx.pid;\n"
                               "error_log stderr;\nevents {}\nhttp { access_log off;\n" + config + "\n}\n")
        proxy = subprocess.Popen(["nginx", "-p", str(root), "-c", str(config_path)],
                                 stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        close.callback(stop_nginx, proxy)
        for _ in range(50):
            with contextlib.suppress(OSError):
                assert state["probe_http"](18094, "GET", "/_cloudpilot/backend-handoff") == (404, state["IDLE"])
                break
            time.sleep(.05)
        else:
            raise RuntimeError("disposable dispatch listener did not become ready")

        dropins.mkdir()
        close.callback(cleanup, "systemctl", "daemon-reload")
        close.callback(dropins.rmdir)
        close.callback(settings["PIN"].unlink, missing_ok=True)
        close.callback(settings["SOCKET_CHECK"].unlink, missing_ok=True)
        close.callback(base.unlink, missing_ok=True)
        close.callback(cleanup, "systemctl", "stop", unit)
        settings["SOCKET_CHECK"].write_text("[Service]\nExecStartPre=/usr/bin/true\n")
        base.write_text("[Service]\nType=simple\nRestart=always\nRestartSec=1s\n"
                        f"ExecStart=/usr/bin/docker start -a {names[0]}\n"
                        f"ExecStop=/usr/bin/docker stop -t 30 {names[0]}\n")
        run("systemctl", "daemon-reload")
        run("systemctl", "start", unit)

        scope = {"transaction": secrets.token_hex(16), "host": "a" * 64,
                 "base_unit_sha256": hashlib.sha256(base.read_bytes()).hexdigest(),
                 "socket_dropin_sha256": hashlib.sha256(settings["SOCKET_CHECK"].read_bytes()).hexdigest(),
                 "prior": {"container": ids[0], "commit": "b" * 40, "receipt_sha256": "c" * 64},
                 "candidate": {"container": ids[1], "commit": "d" * 40, "receipt_sha256": "e" * 64}}
        host, journal = state["Host"](), state["Journal"](settings["STATE"])
        for _ in range(60):
            prior, = host.inspect(ids[:1])
            if prior["State"]["Running"]:
                break
            time.sleep(.1)
        else:
            raise RuntimeError("disposable initial backend did not become active")
        staging_scope = dict(scope, candidate={"commit": "d" * 40, "receipt_sha256": "e" * 64},
                             rollback=ids[1], launch_sha256=state["launch_pin"](prior))
        staging = {"scope": staging_scope, "expires": int(time.time()) + 600}
        staged_name = "cloudpilot-backend-" + "d" * 40
        close.callback(cleanup, *DOCKER, "rm", "-f", staged_name)
        # The receipt and action signature paths are tested in the signed fixture suite.
        # Exercise actual Docker inspection, create, configuration and writer checks here.
        with patch.dict(globals_, {"receipt_image": lambda *args, **kwargs: staged_image}), journal.locked():
            result = state["stage"](host, journal, staging, None, None)
            assert result == state["stage"](host, journal, staging, None, None)
        assert host.inspect([ids[0], ids[1], result["container"]])[2]["State"]["Status"] == "created"
        ids[1] = result["container"]
        scope["candidate"]["container"] = ids[1]
        ship(state, "apply", scope, journal, host)
        candidate = host.inspect(ids)[1]
        assert candidate["State"]["Running"]
        ship(state, "apply", scope, journal, host)
        assert candidate["State"]["StartedAt"] == host.inspect(ids)[1]["State"]["StartedAt"]
        ship(state, "rollback", scope, journal, host)
        prior, candidate = host.inspect(ids)
        assert prior["State"]["Running"] and not candidate["State"]["Running"]
        assert host.unit(scope)[:2] == (ids[0], "active")
        assert not settings["BLOCK"].exists() and not settings["OPEN"].exists()
        print("Verified disposable Docker staging, systemd handoff, idempotent replay, rollback and sealed Nginx.")


if __name__ == "__main__":
    main()
