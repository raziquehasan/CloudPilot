import importlib.util
import io
import json
import subprocess
import tarfile
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("release", Path(__file__).with_name("public-release.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


def _make_landing_tar(directory, release_id):
    """Build a valid landing.tar.gz whose CSP matches its archived index.html."""
    assets = dict(release.walk_static(directory / "static"))
    asset_name = sorted(assets)[0]
    prefix = f"{release.CDN}/assets/{release_id}/_next/static/"
    index_html = (
        "<!doctype html><html><head></head><body>"
        f'<script src="{prefix}{asset_name}"></script>'
        "<script>const cloudpilot = 1;</script>"
        "</body></html>"
    )
    document = release.LandingDocument()
    document.feed(index_html)
    policy = release.landing_policy(index_html, assets, release_id)
    members = {
        "index.html": index_html.encode("utf-8"),
        "favicon.svg": b"<svg/>",
        "favicon.ico": b"",
        "access.html": b"<html></html>",
        "landing-headers.conf": (policy + "\n").encode("utf-8"),
    }
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for name in sorted(release.LANDING_FILES):
            data = members[name]
            info = tarfile.TarInfo(name=name)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    (directory / "landing.tar.gz").write_bytes(buffer.getvalue())


class PublicationTests(unittest.TestCase):
    release_id = "a" * 40 + "-2-1"

    def test_landing_release_rejects_the_retired_restriction_notice(self):
        script = f'<script src="{release.CDN}/assets/{self.release_id}/_next/static/app.js"></script>'
        script += "<script>const cloudpilot = 1;</script>"
        release.landing_policy(script + '<a href="/signup">Sign up</a>', {"app.js": None}, self.release_id)
        for markup in (
            "<p>Account access is currently restricted.</p>",
            "<p><svg aria-hidden='true'></svg>Account access <strong>is</strong>&nbsp;currently restricted.</p>",
            '<script>self.__next_f.push(["Account access is currently restricted."])</script>',
        ):
            with self.subTest(markup=markup), self.assertRaisesRegex(ValueError, "retired account restriction notice"):
                release.landing_policy(script + markup, {"app.js": None}, self.release_id)

    def test_verify_live_checks_the_approved_origin_html_and_csp_on_both_requests(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            (directory / "static").mkdir()
            (directory / "static/app.js").write_text("console.log(1);")
            _make_landing_tar(directory, self.release_id)
            (directory / "publication.json").write_text(json.dumps(release.publication(directory, self.release_id)))
            with tarfile.open(directory / "landing.tar.gz") as archive:
                index = archive.extractfile("index.html").read()
                csp = archive.extractfile("landing-headers.conf").read().decode().split('"')[1]

            for stale in (None, "html", "csp", "redirect"):
                calls = []

                def fetch(request, *, timeout):
                    self.assertEqual(timeout, 15)
                    calls.append(request)
                    response = Mock()
                    response.status = 200
                    response.geturl.return_value = (f"{release.ORIGIN}/login"
                                                    if stale == "redirect" and len(calls) == 2 else request.full_url)
                    response.headers = {"Content-Security-Policy": "default-src 'none'"
                                        if stale == "csp" and len(calls) == 2 else csp}
                    response.read.return_value = b"previous release" if stale == "html" and len(calls) == 2 else index
                    response.__enter__ = lambda _: response
                    response.__exit__ = lambda *_: None
                    return response

                with self.subTest(stale=stale), patch.object(release, "urlopen", side_effect=fetch):
                    if stale is None:
                        release.verify(directory, self.release_id, live=True)
                    else:
                        reason = {"html": "Live homepage HTML differs", "csp": "Live homepage CSP does not match",
                                  "redirect": "did not return the requested landing directly"}[stale]
                        with self.assertRaisesRegex(ValueError, reason):
                            release.verify(directory, self.release_id, live=True)
                    self.assertEqual(len(calls), 2)
                    self.assertEqual(calls[0].full_url, release.ORIGIN + "/")
                    self.assertTrue(calls[1].full_url.startswith(release.ORIGIN + "/?landing-verification="))
                    self.assertEqual(calls[1].get_header("Cache-control"), "no-cache")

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
            asset = directory / "static" / "app.js"
            asset.write_bytes(b"console.log(1);")
            _make_landing_tar(directory, self.release_id)
            marker = directory / "publication.json"
            marker.write_text(json.dumps(release.publication(directory, self.release_id)))
            asset.write_bytes(b"altered")
            with self.assertRaisesRegex(ValueError, "checksum verification"):
                release.publish(directory, self.release_id)
            oidc.assert_not_called()
            put.assert_not_called()

            asset.write_bytes(b"console.log(1);")
            marker.write_text(json.dumps(release.publication(directory, self.release_id)))
            oidc.return_value.__enter__.return_value = Mock(read=lambda: '{"value":"fixture"}')
            cli.return_value = json.dumps({"Credentials": {
                "AccessKeyId": "fixture", "SecretAccessKey": "fixture", "SessionToken": "fixture",
            }})
            def interrupted(*args):
                if args[2].endswith("landing.tar.gz"):
                    raise OSError("fixture upload failure")
            put.side_effect = interrupted
            with self.assertRaises(SystemExit) as cm:
                release.publish(directory, self.release_id)
            self.assertEqual(str(cm.exception), "S3 upload failed")
            self.assertFalse(any(call.args[2].endswith("publication.json") for call in put.call_args_list))

            put.reset_mock(side_effect=True)
            release.publish(directory, self.release_id)
            self.assertEqual([(call.args[1], call.args[2]) for call in put.call_args_list], [
                (release.STATIC_BUCKET, f"assets/{self.release_id}/_next/static/app.js"),
                (release.PRIVATE_BUCKET, f"candidates/{self.release_id}/landing.tar.gz"),
                (release.PRIVATE_BUCKET, f"candidates/{self.release_id}/publication.json"),
            ])

    def test_oidc_token_request_failure_is_sanitized(self):
        account = "123456789012"
        env = {
            "GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": "refs/heads/main",
            "GITHUB_REPOSITORY": "raziquehasan/CloudPilot", "PUBLISH_PERMISSIONS_VERIFIED": "true",
            "GITHUB_SHA": "a" * 40, "GITHUB_RUN_ID": "2", "GITHUB_RUN_ATTEMPT": "1",
            "S3_OWNER_ACCOUNT": account, "PUBLISH_ROLE_ARN": f"arn:aws:iam::{account}:role/CloudPilotPublicPublisher",
            "ACTIONS_ID_TOKEN_REQUEST_URL": "https://token.example.test", "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "fixture",
        }
        with tempfile.TemporaryDirectory() as temp, patch.dict(release.os.environ, env), \
             patch.object(release, "urlopen") as oidc:
            directory = Path(temp)
            (directory / "static").mkdir()
            asset = directory / "static" / "app.js"
            asset.write_bytes(b"console.log(1);")
            _make_landing_tar(directory, self.release_id)
            marker = directory / "publication.json"
            marker.write_text(json.dumps(release.publication(directory, self.release_id)))
            oidc.side_effect = OSError("network unreachable")
            with self.assertRaises(SystemExit) as cm:
                release.publish(directory, self.release_id)
            self.assertEqual(str(cm.exception), "OIDC token request failed")
            oidc.assert_called_once()

    def test_sts_role_assumption_failure_is_sanitized(self):
        account = "123456789012"
        env = {
            "GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": "refs/heads/main",
            "GITHUB_REPOSITORY": "raziquehasan/CloudPilot", "PUBLISH_PERMISSIONS_VERIFIED": "true",
            "GITHUB_SHA": "a" * 40, "GITHUB_RUN_ID": "2", "GITHUB_RUN_ATTEMPT": "1",
            "S3_OWNER_ACCOUNT": account, "PUBLISH_ROLE_ARN": f"arn:aws:iam::{account}:role/CloudPilotPublicPublisher",
            "ACTIONS_ID_TOKEN_REQUEST_URL": "https://token.example.test", "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "fixture",
        }
        with tempfile.TemporaryDirectory() as temp, patch.dict(release.os.environ, env), \
             patch.object(release, "urlopen") as oidc, patch.object(release, "command") as cli:
            directory = Path(temp)
            (directory / "static").mkdir()
            asset = directory / "static" / "app.js"
            asset.write_bytes(b"console.log(1);")
            _make_landing_tar(directory, self.release_id)
            marker = directory / "publication.json"
            marker.write_text(json.dumps(release.publication(directory, self.release_id)))
            oidc.return_value.__enter__.return_value = Mock(read=lambda: '{"value":"fixture"}')
            cli.side_effect = subprocess.CalledProcessError(1, ["aws", "sts", "assume-role-with-web-identity"])
            with self.assertRaises(SystemExit) as cm:
                release.publish(directory, self.release_id)
            self.assertEqual(str(cm.exception), "STS role assumption failed")

    def test_missing_oidc_env_var_is_sanitized(self):
        account = "123456789012"
        env = {
            "GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": "refs/heads/main",
            "GITHUB_REPOSITORY": "raziquehasan/CloudPilot", "PUBLISH_PERMISSIONS_VERIFIED": "true",
            "GITHUB_SHA": "a" * 40, "GITHUB_RUN_ID": "2", "GITHUB_RUN_ATTEMPT": "1",
            "S3_OWNER_ACCOUNT": account, "PUBLISH_ROLE_ARN": f"arn:aws:iam::{account}:role/CloudPilotPublicPublisher",
        }
        with tempfile.TemporaryDirectory() as temp, patch.dict(release.os.environ, env, clear=True):
            directory = Path(temp)
            (directory / "static").mkdir()
            asset = directory / "static" / "app.js"
            asset.write_bytes(b"console.log(1);")
            _make_landing_tar(directory, self.release_id)
            marker = directory / "publication.json"
            marker.write_text(json.dumps(release.publication(directory, self.release_id)))
            with self.assertRaises(SystemExit) as cm:
                release.publish(directory, self.release_id)
            self.assertEqual(str(cm.exception), "OIDC token request failed")


if __name__ == "__main__":
    unittest.main()
