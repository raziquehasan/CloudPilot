"""Actual public HTTPS console acceptance on the disposable release VM."""
from contextlib import closing
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import re
import socket
import ssl
import subprocess
import sys
import time
from urllib.parse import urlsplit, parse_qs
from uuid import uuid4


ORIGIN = "https://getcloudpilot.in"
CERT = "/etc/letsencrypt/live/getcloudpilot.in/fullchain.pem"
TLS = ssl.create_default_context(cafile=CERT)


def request(path, expected, *, source="127.0.0.2", method="GET", body=None, cookie=None, csrf=None, origin=ORIGIN):
    headers = {"Host": "getcloudpilot.in", "X-Forwarded-For": "203.0.113.99", "Forwarded": "for=203.0.113.99"}
    if origin is not None:
        headers["Origin"] = origin
    if cookie:
        headers["Cookie"] = cookie
    if csrf:
        headers["X-CSRF-Token"] = csrf
    if body is not None:
        headers["Content-Type"] = "application/json"
    with closing(HTTPSConnection("getcloudpilot.in", 443, context=TLS, timeout=10)) as conn:
        conn._create_connection = lambda *_: socket.create_connection(("127.0.0.1", 443), 10, (source, 0))
        conn.request(method, path, json.dumps(body) if body is not None else None, headers)
        response = conn.getresponse()
        assert response.status == expected, (method, path.split("?")[0], response.status, expected)
        return response.headers, response.read()


def sql(statement):
    return subprocess.run(["psql", "-XwqAt", "-h", "127.0.0.1", "-p", "55432", "-U", "postgres", "-d", "fixture",
                           "-v", "ON_ERROR_STOP=1"], input=statement, text=True, capture_output=True,
                          env=dict(os.environ, PGPASSWORD="fixture-admin"), check=True, timeout=15).stdout.strip()


def account(source):
    request("/login", 200, source=source)
    request("/signup", 200, source=source)
    credentials = dict(email=f"console-{uuid4().hex}@example.test", password="Disposable1234")
    request("/api/v1/auth/register", 201, source=source, method="POST", body=dict(credentials, name="Console fixture"))
    headers, _ = request("/api/v1/auth/login", 200, source=source, method="POST", body=credentials)
    cookies = headers.get_all("Set-Cookie")
    session = next(value for value in cookies if value.startswith("__Host-cloudpilot_session="))
    csrf = next(value for value in cookies if value.startswith("__Host-cloudpilot_csrf="))
    assert all(attribute in session for attribute in ("HttpOnly", "Secure", "SameSite=Lax", "Path=/"))
    assert "Domain=" not in session and "HttpOnly" not in csrf
    return "; ".join(value.split(";", 1)[0] for value in (session, csrf)), csrf.split(";", 1)[0].split("=", 1)[1]


def project(cookie, csrf, source):
    response = request("/api/v1/projects", 201, method="POST", body={"name": "Console test"},
                       cookie=cookie, csrf=csrf, source=source)[1]
    project_id = json.loads(response)["data"]["id"]
    assert re.fullmatch(r"[a-f0-9-]{36}", project_id)
    return project_id


def main(application):
    assert os.geteuid() == 0 and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
    assert request("/dashboard/projects", 302)[0]["Location"].endswith("/login")
    for path in ("/api/v1/projects", "/api/v1/workspaces", "/api/v1/alerts/overview"):
        request(path, 401)
    for path in ("/api/v1/auth/session", "/api/v1/health/ready", "/metrics", "/health", "/api/v1/internal",
                 "/_cloudpilot_session", "/api/v1/monitoring/platform/bogus", "/api/v1/alerts/platform/bogus"):
        request(path, 404)
    # Platform monitoring and platform alert scopes reach the API: unauthenticated
    # requests get 401 and authenticated non-operators get 403, never metrics.
    for path in ("/api/v1/monitoring/platform/overview", "/api/v1/monitoring/platform/workers",
                 "/api/v1/alerts/platform/overview", "/api/v1/alerts/platform/rules"):
        request(path, 401)
    headers, _ = request("/api/v1/auth/github/start", 302)
    redirect = urlsplit(headers["Location"])
    assert redirect.netloc == "github.com" and redirect.scheme == "https"
    assert parse_qs(redirect.query)["redirect_uri"] == [f"{ORIGIN}/api/v1/auth/github/callback"]
    assert parse_qs(redirect.query)["code_challenge_method"] == ["S256"]
    assert request("/api/v1/auth/github/callback?code=fixture&state=invalid", 302)[0]["Location"].endswith("oauth_error=invalid_state")
    cookie, csrf = account("127.0.0.2")
    other_cookie, other_csrf = account("127.0.0.3")
    request("/dashboard/projects", 200, cookie=cookie, source="127.0.0.3")
    request("/api/v1/auth/me", 200, cookie=cookie, source="127.0.0.3")
    # Monitoring and alerts are not enabled in the rehearsal profile, so an
    # authenticated request proves routing plus the auth/session gate via 503.
    for path in ("/api/v1/monitoring/platform/overview", "/api/v1/alerts/platform/overview"):
        request(path, 503, cookie=cookie, source="127.0.0.3")
    request("/api/v1/projects", 403, method="POST", cookie=cookie, body={"name": "Missing CSRF"})
    request("/api/v1/projects", 403, method="POST", cookie=cookie, csrf=csrf,
            origin="https://foreign.example.test", body={"name": "Wrong origin"})
    own, foreign = project(cookie, csrf, "127.0.0.2"), project(other_cookie, other_csrf, "127.0.0.3")
    request(f"/api/v1/projects/{own}", 200, cookie=cookie)
    request(f"/api/v1/projects/{foreign}", 404, cookie=cookie)
    request(f"/api/v1/projects/{foreign}/deployments", 404, cookie=cookie)
    deployments = []
    try:
        for project_id in (own, foreign):
            deployment = str(uuid4())
            sql(f'''INSERT INTO public.deployments (id,"workspaceId","projectId",environment,status,"updatedAt")
                    SELECT '{deployment}',"workspaceId",id,'DEVELOPMENT','STOPPED',now() FROM public.projects WHERE id='{project_id}';''')
            deployments.append(deployment)
        current = f"/api/v1/projects/{own}/deployments/{deployments[0]}"
        external = f"/api/v1/projects/{foreign}/deployments/{deployments[1]}"
        request(current + "/logs", 401)
        request(current + "/logs", 200, cookie=cookie)
        request(external + "/logs", 404, cookie=cookie)
        now = int(time.time() * 1000)
        queries = ("current?metric=infra.container_cpu_ratio",
                   f"history?metric=infra.container_memory_bytes&startMs={now - 60000}&endMs={now}")
        for query in queries:
            request(current + f"/monitoring/{query}", 401)
            request(external + f"/monitoring/{query}", 404, cookie=cookie)
        request(current + "/monitoring/overview", 200, cookie=cookie)
        # Socket.IO performs its own session and subscription authorization behind TLS.
        subprocess.run(["node", str(Path(__file__).with_suffix(".mjs")), str(application)],
                       input=json.dumps(dict(cookie=cookie, own=own, foreign=foreign, deployment=deployments[0],
                                             otherDeployment=deployments[1])), text=True, check=True, timeout=30)
        _, logs = request(current + "/logs", 200, cookie=cookie)
        assert b"fixture-build-log" in logs and b"fixture-runtime-log" in logs
    finally:
        for deployment in deployments:
            sql(f"DELETE FROM public.deployments WHERE id='{deployment}';")
    # The actual runtime endpoints bind to loopback; their names are never routed by the console.
    for port in (8101, 3101):
        endpoints = subprocess.check_output(["ss", "-Hlt", f"sport = :{port}"], text=True).splitlines()
        assert endpoints and all(line.split()[3] == f"127.0.0.1:{port}" for line in endpoints), port
    for container, internal, port in (("release-fixture-pg", "5432/tcp", 55432), ("release-fixture-redis", "6379/tcp", 56379)):
        assert subprocess.check_output(["docker", "port", container, internal], text=True).strip() == f"127.0.0.1:{port}"
    print("PASS public HTTPS authentication, CSRF, tenant isolation, monitoring authorization, and private listeners")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
