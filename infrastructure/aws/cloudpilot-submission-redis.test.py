"""Unit tests for the Redis submission policy inventory and monitoring ACL."""
import json
import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
TOOL = runpy.run_path(str(HERE / "cloudpilot-submission-redis.py"))
ACL = TOOL["ACL"]

BASE = {
    "admin_url": "redis://fixture_operator:fixture-operator@127.0.0.1:6379/0",
    "observer": "fixture_observer",
    "persona": "fixture_persona",
    "queue_prefix": "fixture-submission",
    "log_prefix": "fixture-submission-logs",
}
USERS = ("default", "fixture_operator", "cloudpilot-api", "cloudpilot-worker",
         "fixture_observer", "fixture_persona")


def write_config(directory, **overrides):
    config = dict(BASE, **overrides)
    path = Path(directory) / "submission-redis.json"
    path.write_text(json.dumps(config), encoding="ascii")
    return path


def load_config(directory, **overrides):
    path = write_config(directory, **overrides)
    with patch.dict(ACL, secret=lambda _path: path.read_text(encoding="ascii")):
        return TOOL["load_config"](path)


def policy(commands="-@all +get", flags=None, keys="", channels="",
           selectors=None, passwords=None):
    return {
        "flags": ["on"] if flags is None else flags,
        "passwords": [f"hash-{commands}-{keys}"] if passwords is None else passwords,
        "commands": commands,
        "keys": keys,
        "channels": channels,
        "selectors": [] if selectors is None else selectors,
    }


def fake_inventory(users, policies, aclfile="/data/users.acl"):
    def call(*commands):
        if commands == ("ACL", "WHOAMI"):
            return "fixture_operator"
        if commands == ("ROLE",):
            return ["master"]
        if commands == ("ACL", "USERS"):
            return list(users)
        if commands[:2] == ("ACL", "GETUSER"):
            return policies[commands[2]]
        if commands == ("CONFIG", "GET", "aclfile"):
            return {"aclfile": aclfile}
        raise AssertionError(f"unexpected command {commands}")
    return call


def inventory_policies(users, metrics_commands=None):
    policies = {"default": policy(flags=["off"], passwords=[])}
    for user in users:
        if user == "default":
            continue
        commands = metrics_commands if user == "fixture_metrics" else "-@all +get"
        policies[user] = policy(commands, passwords=[f"pw-{user}"])
    return policies


class LoadConfigTests(unittest.TestCase):
    def test_six_user_config_accepted(self):
        with tempfile.TemporaryDirectory() as directory:
            config, target = load_config(directory)
        self.assertNotIn("metrics", config)
        self.assertEqual(target[2], "fixture_operator")
        self.assertEqual(set(TOOL["profiles"](config, "sealed")),
                         {"cloudpilot-api", "cloudpilot-worker",
                          "fixture_observer", "fixture_persona"})

    def test_metrics_identity_accepted(self):
        with tempfile.TemporaryDirectory() as directory:
            config, _ = load_config(directory, metrics="fixture_metrics")
        profiles = TOOL["profiles"](config, "sealed")
        self.assertEqual(profiles["fixture_metrics"], TOOL["METRICS_COMMANDS"])
        profiles = TOOL["profiles"](config, "open", setinfo=True)
        self.assertEqual(profiles["fixture_metrics"], TOOL["METRICS_COMMANDS"])
        self.assertNotIn(ACL["SETINFO"], profiles["fixture_metrics"])

    def test_unknown_config_key_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(ValueError):
                load_config(directory, surprise="x")

    def test_metrics_duplicate_identity_rejected(self):
        for duplicate in ("fixture_observer", "cloudpilot-api", "default"):
            with tempfile.TemporaryDirectory() as directory:
                with self.assertRaises(ValueError):
                    load_config(directory, metrics=duplicate)

    def test_metrics_non_string_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "submission-redis.json"
            config = dict(BASE, metrics=7)
            path.write_text(json.dumps(config), encoding="ascii")
            with patch.dict(ACL, secret=lambda _path: path.read_text(encoding="ascii")):
                with self.assertRaises(ValueError):
                    TOOL["load_config"](path)


class InventoryTests(unittest.TestCase):
    def inventory(self, users, metrics_commands=None, configured=True):
        config = dict(BASE)
        if configured and "fixture_metrics" in users:
            config["metrics"] = "fixture_metrics"
        expected = TOOL["profiles"](config, "sealed")
        call = fake_inventory(users, inventory_policies(users, metrics_commands))
        return lambda: TOOL["inventory"](call, expected, "fixture_operator")

    def test_six_user_inventory_accepted(self):
        self.inventory(USERS)()

    def test_seven_user_inventory_accepted_when_configured(self):
        self.inventory((*USERS, "fixture_metrics"),
                       "-@all +info|server +info|clients +info|memory +info|stats")()

    def test_seven_user_inventory_rejected_when_unconfigured(self):
        with self.assertRaises(ValueError):
            self.inventory((*USERS, "fixture_metrics"), configured=False)()

    def test_unexpected_eighth_user_rejected(self):
        with self.assertRaises(ValueError):
            self.inventory((*USERS, "fixture_metrics", "intruder"),
                           "-@all +info|server +info|clients +info|memory +info|stats")()

    def test_missing_mandatory_identity_rejected(self):
        with self.assertRaises(ValueError):
            self.inventory(tuple(user for user in USERS if user != "cloudpilot-api"))()

    def test_nopass_metrics_identity_rejected(self):
        users = (*USERS, "fixture_metrics")
        policies = inventory_policies(users, "-@all +info|server")
        policies["fixture_metrics"]["flags"] = ["on", "nopass"]
        call = fake_inventory(users, policies)
        expected = TOOL["profiles"]({**BASE, "metrics": "fixture_metrics"}, "sealed")
        with self.assertRaises(ValueError):
            TOOL["inventory"](call, expected, "fixture_operator")

    def test_multiple_metrics_passwords_rejected(self):
        users = (*USERS, "fixture_metrics")
        policies = inventory_policies(users, "-@all +info|server")
        policies["fixture_metrics"]["passwords"] = ["pw-a", "pw-b"]
        call = fake_inventory(users, policies)
        expected = TOOL["profiles"]({**BASE, "metrics": "fixture_metrics"}, "sealed")
        with self.assertRaises(ValueError):
            TOOL["inventory"](call, expected, "fixture_operator")

    def test_shared_metrics_password_rejected(self):
        users = (*USERS, "fixture_metrics")
        policies = inventory_policies(users, "-@all +info|server")
        policies["fixture_metrics"]["passwords"] = ["pw-cloudpilot-api"]
        call = fake_inventory(users, policies)
        expected = TOOL["profiles"]({**BASE, "metrics": "fixture_metrics"}, "sealed")
        with self.assertRaises(ValueError):
            TOOL["inventory"](call, expected, "fixture_operator")

    def test_administrator_nopass_rejected(self):
        users = (*USERS, "fixture_metrics")
        policies = inventory_policies(users, "-@all +info|server")
        policies["fixture_operator"]["flags"] = ["on", "nopass"]
        call = fake_inventory(users, policies)
        expected = TOOL["profiles"]({**BASE, "metrics": "fixture_metrics"}, "sealed")
        with self.assertRaises(ValueError):
            TOOL["inventory"](call, expected, "fixture_operator")

    def test_administrator_multiple_passwords_rejected(self):
        users = (*USERS, "fixture_metrics")
        policies = inventory_policies(users, "-@all +info|server")
        policies["fixture_operator"]["passwords"] = ["pw-a", "pw-b"]
        call = fake_inventory(users, policies)
        expected = TOOL["profiles"]({**BASE, "metrics": "fixture_metrics"}, "sealed")
        with self.assertRaises(ValueError):
            TOOL["inventory"](call, expected, "fixture_operator")

    def test_administrator_shared_password_rejected(self):
        users = (*USERS, "fixture_metrics")
        policies = inventory_policies(users, "-@all +info|server")
        policies["fixture_operator"]["passwords"] = ["pw-cloudpilot-worker"]
        call = fake_inventory(users, policies)
        expected = TOOL["profiles"]({**BASE, "metrics": "fixture_metrics"}, "sealed")
        with self.assertRaises(ValueError):
            TOOL["inventory"](call, expected, "fixture_operator")


class MetricsContractTests(unittest.TestCase):
    VALID = policy(
        "-@all +info|server +info|clients +info|memory +info|stats",
        flags=["on", "sanitize-payload"])

    def test_exact_contract_accepted(self):
        TOOL["metrics_contract"](dict(self.VALID))

    def test_flag_variants(self):
        for flags in (["on"], ["on", "sanitize-payload"]):
            TOOL["metrics_contract"]({**self.VALID, "flags": flags})
        for flags in (["on", "nopass"], ["on", "allkeys"], ["sanitize-payload"]):
            with self.assertRaises(ValueError):
                TOOL["metrics_contract"]({**self.VALID, "flags": flags})

    def test_unexpected_commands_rejected(self):
        for commands in (
            "-@all +info|server +info|clients +info|memory +info|stats +get",
            "-@all +info",
            "+info|server +info|clients +info|memory +info|stats",
            "-@all +info|server +info|clients +info|memory +info|stats +info|server",
            "-@all +eval",
        ):
            with self.assertRaises(ValueError, msg=commands):
                TOOL["metrics_contract"]({**self.VALID, "commands": commands})

    def test_key_channel_selector_permissions_rejected(self):
        for change in ({"keys": "~*"}, {"channels": "&*"},
                       {"selectors": [{"commands": "-@all +get", "keys": "~*",
                                       "channels": ""}]}):
            with self.assertRaises(ValueError):
                TOOL["metrics_contract"]({**self.VALID, **change})

    def test_dryrun_effective_permissions(self):
        def call(*commands):
            if commands[:2] == ("ACL", "DRYRUN") and commands[3] == "INFO" and len(commands) == 5:
                return "OK"
            raise ACL["RedisReplyError"]("ERR This user has no permissions to run the 'x' command")
        # guarded_call-style wrapper used by apply/verify maps NOPERM to False.
        def guarded(*commands):
            try:
                return call(*commands)
            except ACL["RedisReplyError"] as error:
                if commands[:2] == ("ACL", "DRYRUN") and str(error).startswith(
                        "ERR This user has no permissions"):
                    return False
                raise
        TOOL["metrics_dryrun"](guarded, "fixture_metrics")

        def denied_info(*commands):
            if commands[:2] == ("ACL", "DRYRUN") and commands[3] == "INFO":
                return False
            return "OK"
        with self.assertRaises(ValueError):
            TOOL["metrics_dryrun"](denied_info, "fixture_metrics")


class GuardedCallTests(unittest.TestCase):
    TARGET = ("127.0.0.1", 6379, "fixture_operator", "fixture-operator")

    def test_dryrun_noperm_maps_to_false(self):
        def fake(target, *commands):
            raise ACL["RedisReplyError"](
                "ERR This user has no permissions to run the 'acl|dryrun' command")
        with patch.dict(ACL, redis_call=fake):
            self.assertFalse(TOOL["guarded_call"](
                self.TARGET, "ACL", "DRYRUN", "cloudpilot-api", "FLUSHALL"))

    def test_non_dryrun_error_propagates(self):
        def fake(target, *commands):
            raise ACL["RedisReplyError"](
                "ERR This user has no permissions to run the 'acl|dryrun' command")
        with patch.dict(ACL, redis_call=fake):
            with self.assertRaises(ACL["RedisReplyError"]):
                TOOL["guarded_call"](self.TARGET, "ACL", "LIST")

    def test_malformed_reply_propagates(self):
        def fake(target, *commands):
            raise ACL["RedisReplyError"]("malformed Redis reply")
        with patch.dict(ACL, redis_call=fake):
            with self.assertRaises(ACL["RedisReplyError"]):
                TOOL["guarded_call"](
                    self.TARGET, "ACL", "DRYRUN", "cloudpilot-api", "FLUSHALL")

    def test_successful_reply_returned(self):
        with patch.dict(ACL, redis_call=lambda target, *commands: "OK"):
            self.assertEqual(TOOL["guarded_call"](self.TARGET, "ACL", "SAVE"), "OK")


if __name__ == "__main__":
    unittest.main()
