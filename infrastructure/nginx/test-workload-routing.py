"""Test the installed workload template against a disposable TLS and Unix socket fixture."""
from contextlib import closing
from http.client import HTTPResponse
from http.server import BaseHTTPRequestHandler
from pathlib import Path
import socket
import socketserver
import ssl
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
from time import sleep

DOMAIN = "pilot-example.com"
HOST = "p-demo-" + "a" * 32 + "." + DOMAIN
OTHER = "p-other-" + "b" * 32 + "." + DOMAIN


class Gateway(BaseHTTPRequestHandler):
    def do_GET(self):
        assert self.headers["X-Real-IP"] == "127.0.0.1"
        assert self.headers.get("Cookie") is None
        assert self.headers.get("Authorization") is None
        assert self.headers.get("X-CSRF-Token") is None
        known = self.headers["Host"] == HOST
        self.send_response(200 if known else 404)
        self.send_header("X-Accel-Redirect", "/internal")
        self.send_header("Set-Cookie", "fixture=sensitive; Domain=" + DOMAIN)
        self.end_headers()
        self.wfile.write(b"workload" if known else b"unknown")

    def log_message(self, *_args):
        pass


def free_port():
    with closing(socket.socket()) as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


def main():
    with TemporaryDirectory() as directory:
        root = Path(directory)
        cert, key, edge = (root / name for name in ("cert.pem", "key.pem", "edge.sock"))
        http_port, tls_port = free_port(), free_port()
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                        "-subj", "/CN=*" + DOMAIN, "-addext", "subjectAltName=DNS:*." + DOMAIN,
                        "-keyout", str(key), "-out", str(cert)], check=True, capture_output=True)
        tls = ssl.create_default_context(cafile=str(cert))
        template = (Path(__file__).parent / "workload-site.conf.template").read_text()
        vhost = (template.replace("@WORKLOAD_DOMAIN@", DOMAIN).replace("@WORKLOAD_DOMAIN_REGEX@", DOMAIN.replace(".", r"\\."))
                 .replace("listen 80;", f"listen 127.0.0.1:{http_port};")
                 .replace("listen 443 ssl;", f"listen 127.0.0.1:{tls_port} ssl;")
                 .replace("/etc/letsencrypt/live/cloudpilot-workloads/fullchain.pem", str(cert))
                 .replace("/etc/letsencrypt/live/cloudpilot-workloads/privkey.pem", str(key))
                 .replace("/run/cloudpilot-hosting/edge.sock", str(edge)))
        temp_paths = " ".join(f"{name}_temp_path {root}/{name};" for name in ("client_body", "proxy", "fastcgi", "uwsgi", "scgi"))
        config = root / "nginx.conf"
        config.write_text(f"master_process off; pid {root}/nginx.pid; error_log stderr; events {{}} "
                          f"http {{ access_log off; {temp_paths} {vhost} }}")
        command = ["nginx", "-p", f"{root}/", "-c", str(config), "-e", "stderr"]
        subprocess.run([*command, "-t"], check=True)
        invalid = root / "invalid.conf"
        invalid.write_text(config.read_text() + "\ncloudpilot_invalid_fixture;\n")
        assert subprocess.run(["nginx", "-p", f"{root}/", "-c", str(invalid), "-t"],
                              capture_output=True).returncode != 0

        def request(port, host, sni=None, extra=""):
            raw = socket.create_connection(("127.0.0.1", port), timeout=5)
            with closing(tls.wrap_socket(raw, server_hostname=sni) if sni else raw) as conn:
                conn.sendall((f"GET / HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n" + extra + "\r\n").encode())
                response = HTTPResponse(conn)
                response.begin()
                return response.status, response.headers, response.read()

        with socketserver.UnixStreamServer(str(edge), Gateway) as gateway:
            Thread(target=gateway.serve_forever, daemon=True).start()
            with subprocess.Popen([*command, "-g", "daemon off;"]) as nginx:
                try:
                    for _ in range(50):
                        try:
                            with socket.create_connection(("127.0.0.1", http_port), timeout=0.1):
                                break
                        except OSError:
                            assert nginx.poll() is None
                            sleep(0.05)
                    status, headers, body = request(tls_port, HOST, HOST,
                        "Cookie: control=secret\r\nAuthorization: Bearer token\r\nX-CSRF-Token: token\r\n")
                    assert (status, body) == (200, b"workload"), (status, body)
                    assert "Set-Cookie" not in headers
                    assert request(tls_port, OTHER, OTHER)[0] == 404
                    assert request(tls_port, HOST, OTHER)[0] == 421
                    assert request(tls_port, HOST + ":443", HOST)[0] == 421
                    assert request(tls_port, HOST, HOST, "Content-Length: 2097153\r\n")[0] == 413
                    assert request(http_port, HOST)[1]["Location"] == "https://" + HOST + "/"
                    assert request(http_port, "bad." + DOMAIN)[0] == 404
                    replacement = root / "offline.sock"
                    edge.rename(replacement)
                    assert request(tls_port, HOST, HOST)[0] == 502
                    replacement.rename(edge)
                finally:
                    nginx.terminate()
                    nginx.wait(timeout=5)
                    gateway.shutdown()
    print("Workload TLS, Host/SNI, Unix proxy, and credential isolation verified")


if __name__ == "__main__":
    main()
