import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("release", Path(__file__).with_name("public-release.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class PublicationTests(unittest.TestCase):
    release_id = "a" * 40 + "-2-1"

    def test_inline_script_hash_uses_the_literal_script_bytes(self):
        document = release.LandingDocument()
        document.feed('<script>1 < 2 && "&amp;"</script><script src="/script.js"></script>')
        import base64
        import hashlib
        digest = hashlib.sha256(b'1 < 2 && "&amp;"').digest()
        self.assertEqual(document.hashes, {f"'sha256-{base64.b64encode(digest).decode()}'"})
        self.assertEqual(document.resources, {"/script.js"})

    def test_publisher_is_disabled_without_verification(self):
        with patch.dict(release.os.environ, {}, clear=True), patch.object(release, "urlopen") as oidc:
            with self.assertRaisesRegex(ValueError, "Publication disabled"):
                release.publish(Path("unused"), self.release_id)
            oidc.assert_not_called()

    def test_rejects_changed_files_before_oidc_and_publishes_marker_last(self):
        account = "123456789012"
        env = {
            "GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": "refs/heads/main",
            "GITHUB_REPOSITORY": "raziquehasan/CloudPilot", "PUBLISH_PERMISSIONS_VERIFIED": "true",
            "GITHUB_SHA": "a" * 40, "GITHUB_RUN_ID": "2", "GITHUB_RUN_ATTEMPT": "1",
            "S3_OWNER_ACCOUNT": account, "PUBLISH_ROLE_ARN": f"arn:aws:iam::{account}:role/CloudPilotPublicPublisher",
            "ACTIONS_ID_TOKEN_REQUEST_URL": "https://token.example.test", "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "fixture",
        }
        with tempfile.TemporaryDirectory() as temp, patch.dict(release.os.environ, env), \
             patch.object(release, "urlopen") as oidc, patch.object(release, "command") as cli, \
             patch.object(release, "put") as put:
            directory = Path(temp)
            (directory / "static").mkdir()
            asset = directory / "static" / "style.css"
            asset.write_bytes(b"body {}")
            (directory / "landing.tar.gz").write_bytes(b"landing fixture")
            (directory / "candidate.tar.gz").write_bytes(b"candidate fixture")
            marker = directory / "publication.json"
            marker.write_text(json.dumps(release.publication(directory, self.release_id)))
            asset.write_bytes(b"altered")
            with self.assertRaisesRegex(ValueError, "checksum verification"):
                release.publish(directory, self.release_id)
            oidc.assert_not_called()
            put.assert_not_called()

            asset.write_bytes(b"body {}")
            oidc.return_value.__enter__.return_value = Mock(read=lambda: '{"value":"fixture"}')
            cli.return_value = json.dumps({"Credentials": {
                "AccessKeyId": "fixture", "SecretAccessKey": "fixture", "SessionToken": "fixture",
            }})
            def interrupted(*args):
                if args[2].endswith("candidate.tar.gz"):
                    raise OSError("fixture upload failure")
            put.side_effect = interrupted
            with self.assertRaises(OSError):
                release.publish(directory, self.release_id)
            self.assertFalse(any(call.args[2].endswith("publication.json") for call in put.call_args_list))

            put.reset_mock(side_effect=True)
            release.publish(directory, self.release_id)
            self.assertEqual([(call.args[1], call.args[2]) for call in put.call_args_list], [
                (release.STATIC_BUCKET, f"assets/{self.release_id}/_next/static/style.css"),
                (release.PRIVATE_BUCKET, f"candidates/{self.release_id}/landing.tar.gz"),
                (release.PRIVATE_BUCKET, f"candidates/{self.release_id}/candidate.tar.gz"),
                (release.PRIVATE_BUCKET, f"candidates/{self.release_id}/publication.json"),
            ])


if __name__ == "__main__":
    unittest.main()
