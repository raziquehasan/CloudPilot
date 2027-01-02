#!/usr/bin/env python3
"""Read-only verification of the dedicated public Persona Redis account.

``redis_call`` supports the JSON reply contract emitted by ``redis-cli
--json``: successful replies parse as JSON and Redis error replies arrive as
``error:"<message>"``. Bulk-string payloads such as CLIENT LIST are returned
as opaque JSON strings; callers must treat them as untrusted data and never
log them. Replies outside this contract are rejected fail-closed.
"""

import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
from urllib.parse import unquote, urlsplit


ALLOWED = {
    "+auth", "+hello", "+ping", "+info", "+select",
    "+client|setname",
    "+get", "+set", "+incr", "+expire", "+eval",
}

NAMESPACE = "~cloudpilot:persona:public:*"
SETINFO = "+client|setinfo"


def require(condition):
    if not condition:
        raise ValueError("Redis ACL verification refused")


class RedisReplyError(ValueError):
    """Redis returned an error reply or a response outside the JSON contract."""


_ERROR_REPLY = re.compile(r'^error:"(.*)"$', re.DOTALL)


def secret(path):
    path = Path(path)
    info = path.lstat()

    require(
        stat.S_ISREG(info.st_mode)
        and info.st_uid == 0
        and stat.S_IMODE(info.st_mode) == 0o600
        and info.st_nlink == 1
        and 0 < info.st_size <= 4096
    )

    return path.read_text(encoding="ascii").strip()


def connection(value, *, allow_default=False):
    url = urlsplit(value)

    require(
        url.scheme == "redis"
        and url.hostname in {"127.0.0.1", "::1"}
        and url.username
        and re.fullmatch(r"[A-Za-z0-9_-]{1,64}", url.username)
        and (allow_default or url.username.lower() != "default")
        and url.password
        and url.path in {"", "/", "/0"}
        and "?" not in value
        and "#" not in value
    )

    password = unquote(url.password, errors="strict")
    require(password and "\x00" not in password)

    port = url.port if url.port is not None else 6379
    require(1 <= port <= 65535)

    return url.hostname, port, url.username, password


def redis_call(target, *commands):
    host, port, username, password = target

    result = subprocess.run(
        [
            "/usr/bin/redis-cli",
            "--json",
            "-h", host,
            "-p", str(port),
            "--user", username,
            *commands,
        ],
        env={
            "PATH": "/usr/bin:/bin",
            "LC_ALL": "C",
            "REDISCLI_AUTH": password,
        },
        capture_output=True,
        text=True,
        timeout=5,
        check=True,
    )

    require(len(result.stdout) <= 65536)
    require(not result.stderr)

    output = result.stdout.strip()
    error = _ERROR_REPLY.match(output)
    if error:
        # Error replies are not JSON. Surface only a bounded message; raw
        # command output never leaves this helper.
        raise RedisReplyError(error.group(1)[:200])
    try:
        return json.loads(output)
    except json.JSONDecodeError:
        raise RedisReplyError("malformed Redis reply") from None


def supports_setinfo(call):
    reply = call("COMMAND", "INFO", "client|setinfo")
    require(isinstance(reply, list) and len(reply) == 1)
    if reply[0] is None:
        return False
    require(isinstance(reply[0], list) and reply[0] and reply[0][0] == "client|setinfo")
    return True


def allowed_commands(setinfo):
    return ALLOWED | ({SETINFO} if setinfo else set())


def verify_acl(application, administrator):
    require(application[:2] == administrator[:2])
    require(application[2] != administrator[2])

    username = application[2]

    require(redis_call(application, "PING") == "PONG")

    policy = redis_call(
        administrator, "ACL", "GETUSER", username
    )

    if isinstance(policy, list):
        require(len(policy) == 12)
        policy = dict(zip(policy[::2], policy[1::2]))

    require(isinstance(policy, dict))

    require(set(policy) == {
        "flags", "passwords", "commands",
        "keys", "channels", "selectors",
    })

    # Redis 7.4 includes sanitize-payload by default.
    flags = set(policy["flags"])
    require(flags in ({"on"}, {"on", "sanitize-payload"}))

    password_hash = hashlib.sha256(
        application[3].encode("utf-8")
    ).hexdigest()

    require(policy["passwords"] == [password_hash])
    require(policy["keys"] == NAMESPACE)
    require(policy["channels"] == "")
    require(policy["selectors"] == [])

    commands = policy["commands"].split()
    allowed = allowed_commands(supports_setinfo(lambda *args: redis_call(administrator, *args)))

    require(commands[0] == "-@all")
    require(set(commands[1:]) == allowed)
    require(len(commands) == len(allowed) + 1)

    for command in [
        ("GET", "cloudpilot:persona:public:thread:verification"),
        ("SET", "cloudpilot:persona:public:thread:verification",
         "fixture", "EX", "60", "NX"),
        ("INCR", "cloudpilot:persona:public:rate:verification"),
        ("EXPIRE", "cloudpilot:persona:public:rate:verification", "60"),
    ]:
        require(
            redis_call(
                administrator, "ACL", "DRYRUN",
                username, *command
            ) == "OK"
        )


def main():
    require(os.geteuid() == 0)
    require(len(sys.argv) == 3)

    application = connection(secret(sys.argv[1]))
    administrator = connection(secret(sys.argv[2]), allow_default=True)

    verify_acl(application, administrator)

    print("PASS: Public Persona Redis ACL verified")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        print("NO-GO: Public Persona Redis ACL verification failed",
              file=sys.stderr)
        raise SystemExit(1) from None
