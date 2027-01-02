import importlib.util
import unittest
from unittest.mock import patch
from pathlib import Path

path = Path("infrastructure/aws/cloudpilot-persona-redis-acl.py")

spec = importlib.util.spec_from_file_location("persona_acl", path)
acl = importlib.util.module_from_spec(spec)
spec.loader.exec_module(acl)


class RedisCompatibilityTests(unittest.TestCase):

    def test_default_admin_allowed(self):
        result = acl.connection(
            "redis://default:fixture@127.0.0.1:6379/0",
            allow_default=True
        )
        self.assertEqual(result[2], "default")

    def test_default_application_denied(self):
        with self.assertRaises(ValueError):
            acl.connection(
                "redis://default:fixture@127.0.0.1:6379/0"
            )

    def test_scoped_application_allowed(self):
        result = acl.connection(
            "redis://persona_public:fixture@127.0.0.1:6379/0"
        )
        self.assertEqual(result[2], "persona_public")

    def test_named_admin_allowed(self):
        result = acl.connection(
            "redis://admin:fixture@127.0.0.1:6379/0",
            allow_default=True
        )
        self.assertEqual(result[2], "admin")

    def test_remote_admin_denied(self):
        with self.assertRaises(ValueError):
            acl.connection(
                "redis://default:fixture@192.0.2.1:6379/0",
                allow_default=True
            )

    def test_missing_password_denied(self):
        with self.assertRaises(ValueError):
            acl.connection(
                "redis://default@127.0.0.1:6379/0",
                allow_default=True
            )

    def test_nonzero_database_denied(self):
        with self.assertRaises(ValueError):
            acl.connection(
                "redis://default:fixture@127.0.0.1:6379/1",
                allow_default=True
            )

    def test_query_parameters_denied(self):
        with self.assertRaises(ValueError):
            acl.connection(
                "redis://default:fixture@127.0.0.1:6379/0?x=1",
                allow_default=True
            )

    def test_same_identity_denied(self):
        identity = acl.connection(
            "redis://persona_public:fixture@127.0.0.1:6379/0"
        )

        with self.assertRaises(ValueError):
            acl.verify_acl(identity, identity)


class RedisReplyTests(unittest.TestCase):
    TARGET = ("127.0.0.1", 6379, "fixture", "fixture-password")

    def reply(self, stdout, stderr=""):
        result = type("Result", (), {"stdout": stdout, "stderr": stderr})()
        return patch.object(acl.subprocess, "run", return_value=result)

    def test_json_reply_returned(self):
        with self.reply('"PONG"\n'):
            self.assertEqual(acl.redis_call(self.TARGET, "PING"), "PONG")

    def test_bulk_string_reply_returned_as_json(self):
        with self.reply('"id=1 addr=127.0.0.1:1 name=client\\n"\n'):
            self.assertIsInstance(
                acl.redis_call(self.TARGET, "CLIENT", "LIST"), str)

    def test_error_reply_raises_reply_error(self):
        with self.reply('error:"ERR This user has no permissions to run the '
                        '\'acl|dryrun\' command"\n'):
            with self.assertRaises(acl.RedisReplyError) as caught:
                acl.redis_call(self.TARGET, "ACL", "DRYRUN", "u", "FLUSHALL")
        self.assertTrue(str(caught.exception).startswith(
            "ERR This user has no permissions"))

    def test_malformed_reply_fails_closed(self):
        for stdout in ("", "not json\n", "{"):
            with self.reply(stdout):
                with self.assertRaises(acl.RedisReplyError):
                    acl.redis_call(self.TARGET, "PING")

    def test_stderr_rejected(self):
        with self.reply('"PONG"\n', stderr="warning\n"):
            with self.assertRaises(ValueError):
                acl.redis_call(self.TARGET, "PING")

    def test_reply_error_is_value_error(self):
        self.assertTrue(issubclass(acl.RedisReplyError, ValueError))


if __name__ == "__main__":
    unittest.main(verbosity=2)
