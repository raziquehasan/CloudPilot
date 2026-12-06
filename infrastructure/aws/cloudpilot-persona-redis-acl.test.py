import importlib.util
import unittest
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


if __name__ == "__main__":
    unittest.main(verbosity=2)