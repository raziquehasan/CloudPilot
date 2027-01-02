"""Disposable Linux tests for signed console authorization and atomic Nginx activation."""
from contextlib import ExitStack, closing
import importlib.util
from pathlib import Path
import os
import shutil
import socket
import ssl
import subprocess
import tempfile
import time
import unittest
from http.client import HTTPSConnection
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("access", HERE / "cloudpilot-console-access.py")
access = importlib.util.module_from_spec(spec)
spec.loader.exec_module(access)


@unittest.skipUnless(getattr(os, "geteuid", lambda: -1)() == 0 and shutil.which("nginx"),
                     "requires disposable Linux root and Nginx")
class ConsoleAccessTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.base = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.site_dir = self.base / "sites"
        self.site_dir.mkdir()
        self.site = self.site_dir / "console.conf"
        self.site.write_text("server { listen 127.0.0.1:PORT ssl; server_name getcloudpilot.in; CERTS location / { return 503; } }\n")
        self.config = self.base / "nginx.conf"
        self.rates_dir = self.base / "conf.d"
        self.rates_dir.mkdir()
        self.dropins = self.base / "dropins"
        self.dropins.mkdir()
        self.root = self.base / "access"
        self.manager = self.base / "manager.py"
        shutil.copyfile(HERE / "cloudpilot-console-access.py", self.manager)
        self.key, self.public = self.base / "key", self.base / "public.pem"
        access.run("openssl", "genpkey", "-algorithm", "RSA", "-out", str(self.key))
        access.run("openssl", "pkey", "-in", str(self.key), "-pubout", "-out", str(self.public))
        self.signer = access.digest(self.public.read_bytes())
        self.cert, self.cert_key = self.base / "cert", self.base / "cert.key"
        access.run("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                   "-subj", "/CN=getcloudpilot.in", "-addext", "subjectAltName=DNS:getcloudpilot.in",
                   "-keyout", str(self.cert_key), "-out", str(self.cert))
        with closing(socket.socket()) as listener:
            listener.bind(("127.0.0.1", 0))
            self.port = listener.getsockname()[1]
        certs = f"ssl_certificate {self.cert}; ssl_certificate_key {self.cert_key};"
        self.site.write_text(self.site.read_text().replace("PORT", str(self.port)).replace("CERTS", certs))
        self.previous = self.site.read_bytes()
        self.landing = self.base / "landing"
        self.landing.mkdir(mode=0o755)
        (self.landing / "index.html").write_text("fixture landing")
        (self.landing / "access.html").write_text("fixture closed")
        self.headers = self.base / "landing-headers.conf"
        self.headers.write_text("add_header X-Content-Type-Options nosniff always;\n")
        self.marker = self.base / "ingress.open"
        self.config.write_text(f"user root; pid {self.base}/nginx.pid; error_log {self.base}/error.log; "
                               f"events {{}} http {{ access_log off; include {self.rates_dir}/*.conf; include {self.site}; }}\n")
        for name, value in dict(ROOT=self.root, MANAGER=self.manager, RATES=self.rates_dir / "managed.conf",
                                DROP_IN=self.dropins / "managed.conf", SITE_DIRS=(self.site_dir,), LOCK=self.base).items():
            self.stack.enter_context(patch.object(access, name, value))
        self.actual_run = access.run
        self.fail_reload = False
        self.stack.enter_context(patch.object(access, "run", side_effect=self.command))
        self.nginx = None
        self.addCleanup(self.stop)
        self.start()

    def command(self, *args, **kwargs):
        if args[0] == "nginx":
            return self.actual_run("nginx", "-p", str(self.base), "-c", str(self.config), *args[1:], **kwargs)
        if args[0] == "systemctl":
            if args[1] == "reload":
                if self.fail_reload:
                    self.fail_reload = False
                    raise access.Refusal("fixture-reload-failed")
                return self.command("nginx", "-s", "reload")
            return b""
        return self.actual_run(*args, **kwargs)

    def start(self):
        self.nginx = subprocess.Popen(["nginx", "-p", str(self.base), "-c", str(self.config), "-g", "daemon off;"],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            try:
                with socket.create_connection(("127.0.0.1", self.port), timeout=0.1):
                    return
            except OSError:
                self.assertIsNone(self.nginx.poll())
                time.sleep(0.05)
        self.fail("Nginx did not start")

    def stop(self):
        if self.nginx is not None and self.nginx.poll() is None:
            self.nginx.terminate()
            self.nginx.wait(timeout=10)

    def package(self, mode, reference, alerts="primary", api_port=None):
        package = self.base / reference
        package.mkdir()
        for name in access.FILES:
            source = HERE / name if (HERE / name).exists() else HERE.parent / "nginx" / name
            shutil.copyfile(source, package / name)
        for name in ("cloudpilot-site.conf", "access-closed.conf"):
            path = package / name
            value = path.read_text().replace("/etc/nginx/cloudpilot/landing-headers.conf", str(self.headers))
            value = value.replace("/srv/cloudpilot/landing/current", str(self.landing))
            value = value.replace("listen 443 ssl", f"listen 127.0.0.1:{self.port} ssl")
            value = value.replace("/etc/letsencrypt/live/getcloudpilot.in/fullchain.pem", str(self.cert))
            value = value.replace("/etc/letsencrypt/live/getcloudpilot.in/privkey.pem", str(self.cert_key))
            path.write_text(value)
        fence = package / "submission-ingress.nginx.inc"
        fence.write_text(fence.read_text().replace("/var/lib/cloudpilot-submission/ingress.open", str(self.marker)))
        # A deliberately denied CIDR verifies that public mode has no canary dependency.
        (package / "console-allowlist.conf").write_text("allow 192.0.2.1;\ndeny all;\n")
        if api_port is not None:
            public_access = package / "access-public.conf"
            public_access.write_text(public_access.read_text().replace("127.0.0.1:8101", f"127.0.0.1:{api_port}"))
        manifest = package / access.MANIFEST
        manifest.write_bytes(access.json_bytes(access.manifest(package, "a" * 40, mode, reference, alerts)))
        access.run("openssl", "dgst", "-sha256", "-sign", str(self.key), "-out", str(package / access.SIGNATURE), str(manifest))
        return package, access.digest(manifest.read_bytes())

    def activate(self, package, pin, bootstrap=False):
        return access.activate(package, self.public, self.signer, pin, self.site if bootstrap else None,
                               access.digest(self.previous) if bootstrap else None)

    def status(self, path, method="GET"):
        tls = ssl.create_default_context(cafile=str(self.cert))
        with closing(HTTPSConnection("getcloudpilot.in", self.port, context=tls, timeout=5)) as conn:
            conn._create_connection = lambda *_: socket.create_connection(("127.0.0.1", self.port), 5)
            conn.request(method, path, headers={"Host": "getcloudpilot.in"})
            return conn.getresponse().status

    def test_public_git_routes_enforce_methods_and_submission_barrier(self):
        class FixtureAPI(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(204)
                self.end_headers()

            do_POST = do_GET

            def log_message(self, *_):
                pass

        with HTTPServer(("127.0.0.1", 0), FixtureAPI) as server:
            thread = Thread(target=server.serve_forever)
            thread.start()
            try:
                package, pin = self.package("PUBLIC", "public-git-approval", api_port=server.server_port)
                self.activate(package, pin, bootstrap=True)
                root = "/api/v1/github/public"
                refs = root + "/projects/4f9744da-f3f0-4094-a60a-0114145b755d/refs"
                # nginx reload is asynchronous and old workers can briefly keep
                # serving the previous generation; require sustained live responses.
                deadline = time.monotonic() + 15
                live = 0
                while live < 5:
                    self.assertLess(time.monotonic(), deadline, "signed PUBLIC generation did not become live")
                    live = live + 1 if self.status(refs) == 204 else 0
                    time.sleep(0.1)
                for path in (root + "/validate", root + "/import"):
                    self.assertEqual(self.status(path, "POST"), 503)
                self.assertEqual(self.status(refs), 204)
                self.marker.touch()
                for path in (root + "/validate", root + "/import"):
                    self.assertEqual(self.status(path, "POST"), 204)
                    self.assertEqual(self.status(path), 404)
                self.assertEqual(self.status(refs, "POST"), 404)
                self.assertEqual(self.status(root + "/projects/not-a-uuid/refs"), 404)
                self.assertEqual(self.status(root + "/deploy", "POST"), 404)
                self.assertEqual(self.status(root + "/import/extra", "POST"), 404)
                self.assertEqual(self.status("/api/v1/health/ready"), 404)
            finally:
                server.shutdown()
                thread.join()

    def test_signed_modes_reload_cold_start_and_failed_activation(self):
        closed, closed_pin = self.package("CLOSED", "closed-approval")
        restricted, restricted_pin = self.package("RESTRICTED", "restricted-approval")
        public, public_pin = self.package("PUBLIC", "public-approval")
        with self.assertRaisesRegex(access.Refusal, "approval-or-signer"):
            self.activate(public, "b" * 64, bootstrap=True)
        self.assertFalse(self.root.exists())
        extra = public / "unexpected.conf"
        extra.write_text("fixture")
        with self.assertRaisesRegex(access.Refusal, "unexpected-package-files"):
            self.activate(public, public_pin, bootstrap=True)
        extra.unlink()
        config = public / "access-public.conf"
        original = config.read_bytes()
        config.write_bytes(original + b"\n# unsigned change\n")
        with self.assertRaisesRegex(access.Refusal, "package-checksum-mismatch"):
            self.activate(public, public_pin, bootstrap=True)
        config.write_bytes(original)

        self.activate(closed, closed_pin, bootstrap=True)
        self.assertEqual(access.verify_live()["mode"], "CLOSED")
        self.assertEqual(self.status("/login"), 503)
        self.activate(restricted, restricted_pin)
        self.assertEqual(access.verify_live()["mode"], "RESTRICTED")
        time.sleep(0.2)
        self.assertEqual(self.status("/login"), 403)

        self.fail_reload = True
        with self.assertRaisesRegex(access.Refusal, "previous-configuration-restored"):
            self.activate(public, public_pin)
        self.assertEqual(access.verify_live()["mode"], "RESTRICTED")
        self.activate(public, public_pin)
        self.assertEqual(access.verify_live()["mode"], "PUBLIC")
        self.assertEqual(self.status("/api/v1/auth/login", "POST"), 503)
        self.assertEqual(self.status("/api/v1/health/ready"), 404)

        # Reload and an entirely fresh Nginx master use the same durable approval.
        before = os.readlink(self.root / "current")
        self.command("nginx", "-s", "reload")
        self.stop()
        self.assertEqual(access.verify_live()["mode"], "PUBLIC")
        self.start()
        self.assertEqual(os.readlink(self.root / "current"), before)
        self.assertEqual(self.status("/api/v1/auth/login", "POST"), 503)

        # Root-owned files still need exact signed contents. Tampering refuses reload/start.
        _, generation = access.active_generation()
        path = generation / "access.conf"
        original = path.read_bytes()
        path.write_bytes(original + b"\n# unauthorized edit\n")
        with self.assertRaisesRegex(access.Refusal, "rendered-configuration-changed"):
            access.verify_live()
        path.write_bytes(original)
        signature = generation / "package" / access.SIGNATURE
        original = signature.read_bytes()
        signature.write_bytes(b"invalid")
        with self.assertRaises(access.Refusal):
            access.verify_live()
        signature.write_bytes(original)
        self.assertEqual(access.verify_live()["mode"], "PUBLIC")
        dedicated, dedicated_pin = self.package("PUBLIC", "dedicated-alerts-approval", alerts="dedicated")
        self.activate(dedicated, dedicated_pin)
        _, selected = access.active_generation()
        self.assertIn(b"proxy_pass http://127.0.0.1:8102;", (selected / "access.conf").read_bytes())
        self.assertEqual(access.verify_live()["alerts"], "dedicated")
        self.activate(closed, closed_pin)
        self.assertEqual(access.verify_live()["mode"], "CLOSED")


if __name__ == "__main__":
    unittest.main()
