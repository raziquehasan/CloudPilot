"""Rehearse console modes with a fixture certificate and loopback upstreams."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing
from http.client import HTTPSConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import socket
import ssl
import subprocess
import sys
import tarfile
import tempfile
from threading import Thread
import time


class Candidate(BaseHTTPRequestHandler):
    def do_GET(self):
        path = self.path.split("?", 1)[0]
        assert self.headers["Host"] == "getcloudpilot.in"
        assert self.headers["X-Forwarded-Proto"] == "https"
        expected = self.headers.get("X-Fixture-Source", "127.0.0.1")
        assert self.headers["X-Forwarded-For"] == expected
        assert self.headers["X-Real-IP"] == expected
        assert self.headers.get("Forwarded") is None
        if self.server.server_port == 3101:
            if path == "/api/persona/public/agents":
                assert self.headers.get("Authorization") is None
                assert self.headers.get("Cookie") == "cloudpilot_public_guest=fixture-guest"
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"public discovery")
                return
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"candidate web")
        elif path == "/api/v1/auth/session":
            session = self.headers.get("Cookie", "").removeprefix("__Host-cloudpilot_session=")
            self.send_response({"fixture": 204, "throttled": 429, "dependency": 503}.get(session, 401))
            self.end_headers()
        elif path == "/socket.io/":
            assert self.headers["Upgrade"] == "websocket"
            assert self.headers["Connection"].lower() == "upgrade"
            self.send_response(101)
            self.send_header("Upgrade", "websocket")
            self.send_header("Connection", "upgrade")
            self.end_headers()
        else:
            self.send_response(200)
            self.end_headers()
            self.wfile.write(self.path.encode("ascii"))

    def do_POST(self):
        if self.server.server_port == 8101 and self.path in ("/api/v1/auth/register", "/api/v1/auth/login"):
            assert self.headers["X-Forwarded-For"] == self.headers.get("X-Fixture-Source", "127.0.0.1")
            self.send_response(201 if self.path.endswith("register") else 200)
            self.end_headers()
            return
        if self.server.server_port == 8101 and self.path.startswith("/api/v1/alerts/"):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(self.path.encode("ascii"))
            return
        assert self.server.server_port == 3101 and self.path in ("/api/persona/public/chat", "/api/persona/public/threads")
        assert self.headers.get("Cookie") == "cloudpilot_public_guest=fixture-guest"
        assert self.headers.get("Authorization") is None
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(b"data: fixture\n\n")

    def log_message(self, *_args):
        pass


def main(archive_path):
    templates = Path(__file__).resolve().parent
    with tempfile.TemporaryDirectory() as temp, ExitStack() as cleanup:
        root = Path(temp)
        site = root / "landing"
        with tarfile.open(archive_path, "r:gz") as archive:
            archive.extractall(site, filter="data")
        for port in (3101, 8101):
            candidate = cleanup.enter_context(ThreadingHTTPServer(("127.0.0.1", port), Candidate))
            Thread(target=candidate.serve_forever, daemon=True).start()
            cleanup.callback(candidate.shutdown)
        with closing(socket.socket()) as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]

        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                        "-subj", "/CN=getcloudpilot.in", "-addext", "subjectAltName=DNS:getcloudpilot.in",
                        "-keyout", str(root / "key.pem"),
                        "-out", str(root / "cert.pem")], check=True, capture_output=True)
        tls = ssl.create_default_context(cafile=str(root / "cert.pem"))

        def read_template(name):
            return (templates / name).read_text().replace("/etc/nginx/cloudpilot/landing-headers.conf", str(site / "landing-headers.conf")) \
                .replace("/etc/nginx/cloudpilot/", f"{root}/")

        for name in ("access-closed.conf", "access-restricted.conf", "access-public.conf", "console-proxy.conf",
                     "console-allowlist.conf", "persona-public-proxy.conf", "console-public-proxy.conf",
                     "console-public-limits.conf", "console-rate-limits.conf"):
            (root / name).write_text(read_template(name))
        ingress_marker = root / "ingress.open"
        barrier = (templates.parent / "aws" / "submission-ingress.nginx.inc").read_text()
        (root / "submission-ingress.inc").write_text(
            barrier.replace("/var/lib/cloudpilot-submission/ingress.open", str(ingress_marker))
        )
        vhost = (read_template("cloudpilot-site.conf").replace("listen 443 ssl", f"listen 127.0.0.1:{port} ssl")
                 .replace("/srv/cloudpilot/landing/current", str(site))
                 .replace("/etc/letsencrypt/live/getcloudpilot.in/fullchain.pem", str(root / "cert.pem"))
                 .replace("/etc/letsencrypt/live/getcloudpilot.in/privkey.pem", str(root / "key.pem")))

        def request(path, status, method="GET", source="127.0.0.1", **headers):
            with closing(HTTPSConnection("getcloudpilot.in", port, context=tls, timeout=5)) as conn:
                conn._create_connection = lambda _address, *_args: socket.create_connection(("127.0.0.1", port), 5, (source, 0))
                conn.request(method, path, headers={"Host": "getcloudpilot.in", "X-Fixture-Source": source, **headers})
                response = conn.getresponse()
                assert status is None or response.status == status, (path, response.status, status)
                if status is None:
                    return response.status
                return response.headers, response.read()

        blocked = ("/api/persona/public", "/api/persona/public/chat", "/api/persona/public/threads/other",
                   "/api/persona/agents", "/api/persona/architect", "/health", "/metrics", "/api/v1/health/ready")
        for mode in ("closed", "restricted", "maintenance", "denied", "public", "public-maintenance"):
            public = mode.startswith("public")
            include = "public" if public else "closed" if mode == "closed" else "restricted"
            if mode == "denied":
                (root / "console-allowlist.conf").write_text("deny all;\n")
            config = root / "nginx.conf"
            temp_paths = " ".join(f"{name}_temp_path {root}/{name};" for name in ("client_body", "proxy", "fastcgi", "uwsgi", "scgi"))
            site_config = vhost.replace("access-closed.conf", f"access-{include}.conf")
            if mode.endswith("maintenance"):
                ingress_marker.unlink(missing_ok=True)
                site_config = site_config.replace("server {", f"server {{ include {root}/submission-ingress.inc;", 1)
            config.write_text(f"master_process off; pid {root}/nginx.pid; error_log stderr; events {{}} http {{ access_log off; {temp_paths} "
                              f"include {root}/console-rate-limits.conf; {site_config} }}")
            command = ["nginx", "-p", f"{root}/", "-c", str(config), "-e", "stderr"]
            subprocess.run([*command, "-t"], check=True)
            with subprocess.Popen([*command, "-g", "daemon off;"]) as nginx:
                try:
                    for _ in range(50):
                        try:
                            with socket.create_connection(("127.0.0.1", port), timeout=0.1):
                                break
                        except OSError:
                            assert nginx.poll() is None
                            time.sleep(0.1)
                    csp = request("/", 200)[0]["Content-Security-Policy"]
                    assert "'sha256-" in csp and "connect-src 'self';" in csp
                    for path in blocked:
                        request(path, 404)
                    workspace_path = "/api/persona/workspace/fixture/agents"
                    guest = {"Cookie": "__Host-cloudpilot_session=fixture; cloudpilot_public_guest=fixture-guest",
                             "Authorization": "Bearer dashboard-fixture"}
                    if mode == "closed":
                        request("/api/persona/public/agents", 404)
                        request("/api/persona/public/chat", 404, method="POST")
                        request(workspace_path, 404)
                        for path in ("/login", "/signup"):
                            request(path, 503)
                        for path in ("/dashboard", "/api/v1/auth/github/start", "/socket.io/"):
                            request(path, 404)
                    elif mode == "restricted":
                        request(workspace_path, 401)
                        request(workspace_path, 200, Cookie="__Host-cloudpilot_session=fixture")
                        assert request("/dashboard", 302)[0]["Location"].endswith("/login")
                        assert request("/dashboard/projects", 200, Cookie="__Host-cloudpilot_session=fixture")[1] == b"candidate web"
                        request("/dashboard/projects", 429, Cookie="__Host-cloudpilot_session=throttled")
                        request("/dashboard/projects", 503, Cookie="__Host-cloudpilot_session=dependency")
                        for path in ("/api/v1/auth/session", "/api/v1/auth/session/"):
                            request(path, 404, Cookie="__Host-cloudpilot_session=fixture")
                        assert request("/login", 200)[1] == b"candidate web"
                        for path in ("/api/v1/auth/github/start", "/api/v1/auth/github/callback?code=fixture&state=fixture",
                                     "/api/v1/github/installations/authorize/callback?code=fixture"):
                            assert request(path, 200)[1] == path.encode("ascii")
                        request("/socket.io/", 101, Upgrade="websocket", Connection="Upgrade")
                    elif mode.endswith("maintenance"):
                        request(workspace_path, 401)
                        request(workspace_path, 200, Cookie="__Host-cloudpilot_session=fixture")
                        request("/api/persona/public/agents", 200, **guest)
                        for path in ("/api/persona/public/chat", "/api/persona/public/threads",
                                     "/api/persona/workspace/fixture/chat", "/api/v1/projects/fixture/deployments",
                                     "/api/v1/github/webhook"):
                            assert request(path, 503, method="POST", **guest)[1] == b"cloudpilot submission ingress sealed\n"
                        ingress_marker.touch()
                    elif mode == "public":
                        # The old canary allowlist remains deny-all on disk. PUBLIC ignores it.
                        for source in ("127.0.0.2", "127.0.0.3"):
                            spoof = {"X-Forwarded-For": "203.0.113.9", "X-Real-IP": "203.0.113.9",
                                     "Forwarded": "for=203.0.113.9"}
                            request("/login", 200, source=source, **spoof)
                            request("/signup", 200, source=source, **spoof)
                            request("/api/v1/auth/register", 201, method="POST", source=source, **spoof)
                            request("/api/v1/auth/login", 200, method="POST", source=source, **spoof)
                            request("/api/v1/auth/github/start", 200, source=source, **spoof)
                            request("/api/v1/auth/github/callback?code=fixture&state=fixture", 200, source=source)
                            assert request("/dashboard", 302, source=source)[0]["Location"].endswith("/login")
                            request("/dashboard/deployments", 200, source=source, Cookie="__Host-cloudpilot_session=fixture")
                        request("/socket.io/", 401, Upgrade="websocket", Connection="Upgrade")
                        request("/socket.io/", 101, Upgrade="websocket", Connection="Upgrade",
                                Cookie="__Host-cloudpilot_session=fixture")
                        request(workspace_path, 401)
                        request(workspace_path, 200, Cookie="__Host-cloudpilot_session=fixture")
                        for path in ("/api/v1/auth/session", "/api/v1/AUTH/session", "/_cloudpilot_session",
                                     "/api/v1/internal/metrics", "/api/v1/github/webhook", "/api/v1/projects/a/internal",
                                     "/api/v1/projects/a/deployments/b/admin", "/api/v1/auth/%73ession",
                                     "/api/v1/projects/internal", "/api/v1/alerts/rules/internal",
                                     "/api/v1/alerts/platform/unknown", "/api/v1/monitoring/platform/unknown",
                                     "/api/v1/monitoring/deployment/overview", "/api/v1/monitoring/platform"):
                            request(path, 404)
                        # Platform monitoring groups and platform alert scopes proxy
                        # to the API, which enforces session + operator grant; the
                        # edge must not 404 them.
                        for group in ("overview", "api", "workers", "queues", "postgresql", "redis", "health-recovery"):
                            headers, body = request(f"/api/v1/monitoring/platform/{group}?metric=platform.targets_up", 200)
                            assert body == f"/api/v1/monitoring/platform/{group}?metric=platform.targets_up".encode("ascii")
                        alert_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
                        for path in ("/api/v1/alerts/platform/overview", f"/api/v1/alerts/platform/incidents/{alert_id}",
                                     f"/api/v1/alerts/platform/incidents/{alert_id}/events",
                                     f"/api/v1/alerts/platform/rules/{alert_id}", "/api/v1/alerts/platform/rules"):
                            headers, body = request(path, 200)
                            assert body == path.encode("ascii")
                        request(f"/api/v1/alerts/platform/incidents/{alert_id}/acknowledge", 200, method="POST")
                        deployment = "/api/v1/projects/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/deployments/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
                        for path in ("logs", "logs/download", "monitoring/current", "monitoring/history", "health", "recoveries"):
                            request(f"{deployment}/{path}", 200)
                        request(f"{deployment}/internal", 404)
                        with ThreadPoolExecutor(max_workers=16) as requests:
                            statuses = list(requests.map(lambda _: request("/login", None, source="127.0.0.4"), range(60)))
                        assert 429 in statuses and 200 in statuses, statuses
                        request("/login", 200, source="127.0.0.5", **{"X-Forwarded-For": "127.0.0.4"})
                    else:
                        request(workspace_path, 403)
                        for path in ("/login", "/dashboard", "/api/v1/auth/github/start", "/socket.io/"):
                            request(path, 403)
                    if mode != "closed":
                        headers, body = request("/api/persona/public/agents", 200, **guest)
                        assert headers["Cache-Control"] == "no-store" and body == b"public discovery"
                        for path in ("/api/persona/public/chat", "/api/persona/public/threads"):
                            headers, body = request(path, 200, method="POST", **guest)
                            assert headers["Content-Type"] == "text/event-stream" and b"data: fixture" in body
                            request(path + "/", 404, method="POST", **guest)
                finally:
                    nginx.terminate()
                    nginx.wait(timeout=5)
            print(f"PASS Nginx {mode} routing")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
