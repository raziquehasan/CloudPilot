#!/usr/bin/env python3
"""Set and verify Redis 7 queue writer privileges on the control plane."""
import argparse
from getpass import getpass
import hashlib
import json
import os
import re
import runpy
import tempfile
from pathlib import Path

ACL = runpy.run_path(str(Path(__file__).with_name("cloudpilot-persona-redis-acl.py")))
APPS = ("cloudpilot-api", "cloudpilot-worker")
QUEUES = ("deployment", "build", "runtime", "rollback", "diagnostic")
CONNECTION = ("+auth", "+hello", "+ping", "+info", "+select", "+quit",
              "+client|setname")
APPS_COMMON = (*CONNECTION, "+@read", "-@dangerous", "+info", "+@transaction",
               "+eval", "+evalsha", "+script|load", "+script|exists",
               "+publish", "+subscribe", "+unsubscribe", "+psubscribe", "+punsubscribe")
WORKER_HEARTBEAT = ("+set", "+del", "+expire", "+pexpire", "+sadd", "+srem")
OBSERVER = (*CONNECTION, "+acl|whoami", "+role", "+multi", "+exec", "+discard",
            "+exists", "+llen", "+zcard")


def require(condition):
    if not condition:
        raise ValueError("Redis submission policy refused")


def load_config(path):
    config = json.loads(ACL["secret"](path))
    require(isinstance(config, dict) and set(config) == {
        "admin_url", "observer", "persona", "queue_prefix", "log_prefix",
    })
    target = ACL["connection"](config["admin_url"])
    names = (target[2], *APPS, config["observer"], config["persona"])
    require(all(re.fullmatch(r"[A-Za-z0-9_-]{1,64}", name) for name in names if name is not None))
    require(config["observer"] is not None and len(set(names)) == len(names) and "default" not in names)
    require(re.fullmatch(r"[A-Za-z0-9_-]{1,128}", config["queue_prefix"]))
    require(re.fullmatch(r"[A-Za-z0-9_:-]{1,128}", config["log_prefix"]))
    return config, target


def profiles(config, mode, setinfo=False):
    prefix = config["queue_prefix"]
    queue_keys = tuple(f"{prefix}:{queue}:*" for queue in QUEUES)
    heartbeat = (f"{prefix}:worker-heartbeat:*", f"{prefix}:worker-heartbeats:*")
    log_topics = (f"&{config['log_prefix']}:*",)
    # Redis requires an exact channel-pattern ACL for PSUBSCRIBE, even when
    # a broader channel glob already permits publishing to the same topic.
    api_log_topics = (*log_topics, f"&{config['log_prefix']}:deployment:*")
    app_keys = tuple(f"%R~{key}" for key in (*queue_keys, *heartbeat))
    write_queues = tuple(f"%W~{key}" for key in queue_keys) if mode == "open" else ()
    open_commands = ("+@write", "-@dangerous", "+info") if mode == "open" else ()
    result = {
        "cloudpilot-api": (*APPS_COMMON, *open_commands, *app_keys, *write_queues, *api_log_topics),
        "cloudpilot-worker": (*APPS_COMMON, *open_commands, *WORKER_HEARTBEAT, *app_keys,
                              *write_queues, *(f"%W~{key}" for key in heartbeat), *log_topics),
        config["observer"]: (*OBSERVER, *(f"%R~{key}" for key in queue_keys)),
    }
    if config["persona"]:
        result[config["persona"]] = (*sorted(ACL["ALLOWED"]), ACL["NAMESPACE"])
    if setinfo:
        result = {name: (*rules, ACL["SETINFO"]) for name, rules in result.items()}
    return result


def bootstrap(config, target, destination, setinfo):
    require(os.isatty(0))
    # New ACL files start sealed. The operator supplies the same app/observer
    # passwords that are already stored in the corresponding private inputs.
    users = profiles(config, "sealed", setinfo)
    passwords = {name: getpass(f"Redis password for {name}: ") for name in users}
    passwords[target[2]] = target[3]
    require(all(passwords.values()) and len(set(passwords.values())) == len(passwords))
    lines = ["user default off resetpass resetkeys resetchannels -@all"]
    for name, rules in {target[2]: ("~*", "&*", "+@all"), **users}.items():
        password_hash = hashlib.sha256(passwords[name].encode()).hexdigest()
        lines.append(f"user {name} on #{password_hash} {' '.join(rules)}")
    with os.fdopen(os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                           0o600), "w", encoding="ascii") as file:
        file.write("\n".join(lines) + "\n")
        file.flush()
        os.fsync(file.fileno())


def policy(call, name):
    values = call("ACL", "GETUSER", name)
    require(isinstance(values, (dict, list)))
    return dict(zip(values[::2], values[1::2])) if isinstance(values, list) else values


def set_policy(call, name, rules):
    require(call("ACL", "SETUSER", name, "on", "resetkeys", "resetchannels",
                 "clearselectors", "-@all", *rules) == "OK")


def inventory(call, expected, administrator):
    require(call("ACL", "WHOAMI") == administrator and call("ROLE")[0] == "master")
    require(set(call("ACL", "USERS")) == {"default", administrator, *expected})
    require("off" in policy(call, "default")["flags"])
    passwords = []
    for name in (administrator, *expected):
        current = policy(call, name)
        require("on" in current["flags"] and "nopass" not in current["flags"] and len(current["passwords"]) == 1)
        passwords.extend(current["passwords"])
    require(len(set(passwords)) == len(passwords))
    aclfile = call("CONFIG", "GET", "aclfile")
    if isinstance(aclfile, list):
        aclfile = dict(zip(aclfile[::2], aclfile[1::2]))
    require(aclfile["aclfile"])


def fingerprint(call, config, mode):
    # Bind the normalized effective policy to the requested mode and target
    # configuration. ACL LIST includes hashes, which never leave this process.
    payload = [config, mode, sorted(call("ACL", "LIST"))]
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()


def verify(call, config, administrator, mode, receipt):
    inventory(call, profiles(config, mode), administrator)
    require(ACL["secret"](receipt) == fingerprint(call, config, mode))


def apply(call, config, administrator, mode, receipt):
    expected = profiles(config, mode, ACL["supports_setinfo"](call))
    inventory(call, expected, administrator)
    for name, rules in expected.items():
        set_policy(call, name, rules)
        for command in (("ACL", "SETUSER", name, "+@all"), ("FLUSHALL",), ("SWAPDB", "0", "1")):
            require(call("ACL", "DRYRUN", name, *command) != "OK")
        for queue in QUEUES:
            key = f"{config['queue_prefix']}:{queue}:wait"
            allowed = call("ACL", "DRYRUN", name, "LPUSH", key, "probe") == "OK"
            require(allowed == (mode == "open" and name in APPS))
    digest = fingerprint(call, config, mode)
    require(call("ACL", "SAVE") == "OK")
    # A Redis restart must reload the sealed ACL. Publish the local digest
    # only after Redis has persisted the policy.
    with tempfile.NamedTemporaryFile(mode="w", dir=receipt.parent, delete=False) as file:
        file.write(digest + "\n")
        file.flush()
        os.fsync(file.fileno())
    os.replace(file.name, receipt)
    verify(call, config, administrator, mode, receipt)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("apply", "check", "bootstrap"))
    parser.add_argument("mode", choices=("open", "sealed"))
    parser.add_argument("config", type=Path)
    parser.add_argument("--acl-output", type=Path)
    parser.add_argument("--without-client-setinfo", action="store_true")
    args = parser.parse_args()
    config, target = load_config(args.config)
    if args.action == "bootstrap":
        require(args.mode == "sealed" and args.acl_output is not None)
        bootstrap(config, target, args.acl_output, not args.without_client_setinfo)
        return
    require(args.acl_output is None and not args.without_client_setinfo)

    def call(*commands):
        try:
            return ACL["redis_call"](target, *commands)
        except json.JSONDecodeError as error:
            if commands[:2] == ("ACL", "DRYRUN") and error.doc.startswith('error:"ERR This user has no permissions'):
                return False
            raise

    action = apply if args.action == "apply" else verify
    action(call, config, target[2], args.mode, args.config.with_suffix(".sha256"))
    print(f"Redis queue privileges verified: {args.mode}")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        raise SystemExit("NO-GO [redis-submission-policy]") from None
