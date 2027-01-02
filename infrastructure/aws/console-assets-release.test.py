#!/usr/bin/env python3
"""Fixture tests for console-assets-release.py. No AWS or
network access required."""
import hashlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

import importlib.util

SPEC = importlib.util.spec_from_file_location(
    "console_assets_release",
    Path(__file__).with_name("console-assets-release.py"))
module = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(module)

RELEASE = "a" * 40 + "-1-1"
COMMIT = "a" * 40


def make_build(root: Path, count=60):
    """Create a minimal .next build tree with `count` assets."""
    build = root / ".next"
    (build / "static" / "chunks").mkdir(parents=True)
    (build / "BUILD_ID").write_text(RELEASE, encoding="ascii")
    for index in range(count):
        name = f"chunks/app-{index:04d}.js" if index % 2 == 0 \
            else f"chunks/style-{index:04d}.css"
        path = build / "static" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(f"asset-{index}".encode() * (index + 1))
    return build


class TestManifest(unittest.TestCase):
    def test_manifest_covers_every_asset_with_sha256(self):
        with tempfile.TemporaryDirectory() as tmp:
            build = make_build(Path(tmp))
            content = module.manifest_for(build, RELEASE)
            self.assertEqual(content["release"], RELEASE)
            self.assertEqual(content["asset_prefix"],
                             f"{module.CDN}/assets/{RELEASE}")
            self.assertEqual(len(content["files"]), 60)
            for item in content["files"]:
                self.assertEqual(len(item["sha256"]), 64)
                int(item["sha256"], 16)  # valid hex

    def test_manifest_is_deterministic(self):
        with tempfile.TemporaryDirectory() as tmp:
            build = make_build(Path(tmp))
            first = module.manifest_for(build, RELEASE)
            second = module.manifest_for(build, RELEASE)
            self.assertEqual(first, second)

    def test_rejects_build_id_mismatch(self):
        with tempfile.TemporaryDirectory() as tmp:
            build = make_build(Path(tmp))
            (build / "BUILD_ID").write_text("other-release", encoding="ascii")
            with self.assertRaises(ValueError):
                module.manifest_for(build, RELEASE)

    def test_rejects_too_few_assets(self):
        with tempfile.TemporaryDirectory() as tmp:
            build = make_build(Path(tmp), count=3)
            with self.assertRaises(ValueError):
                module.manifest_for(build, RELEASE)

    def test_rejects_symlinks(self):
        with tempfile.TemporaryDirectory() as tmp:
            build = make_build(Path(tmp))
            target = build / "static" / "chunks" / "real.js"
            target.write_text("x", encoding="utf-8")
            link = build / "static" / "chunks" / "link.js"
            try:
                link.symlink_to(target)
            except OSError:
                self.skipTest("symlinks unavailable on this platform")
            with self.assertRaises(ValueError):
                module.manifest_for(build, RELEASE)

    def test_rejects_unexpected_suffix(self):
        with tempfile.TemporaryDirectory() as tmp:
            build = make_build(Path(tmp))
            (build / "static" / "chunks" / "evil.exe").write_text("x")
            with self.assertRaises(ValueError):
                module.manifest_for(build, RELEASE)

    def test_verify_manifest_detects_tampering(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            build = make_build(root)
            manifest = root / "console-assets.json"
            manifest.write_text(json.dumps(
                module.manifest_for(build, RELEASE)), encoding="utf-8")
            module.verify_manifest(manifest, build, RELEASE)
            # Tamper: change one file's expected hash.
            content = json.loads(manifest.read_text())
            content["files"][0]["sha256"] = "0" * 64
            manifest.write_text(json.dumps(content))
            with self.assertRaises(ValueError):
                module.verify_manifest(manifest, build, RELEASE)


class TestVerifyLive(unittest.TestCase):
    def _manifest(self):
        return {"format": 1, "release": RELEASE,
                "files": [
                    {"path": "chunks/a.js", "sha256": "x"},
                    {"path": "chunks/b.css", "sha256": "y"},
                ]}

    def test_verify_live_passes_on_matching_bodies(self):
        bodies = {"chunks/a.js": b"body-a", "chunks/b.css": b"body-css"}
        manifest = self._manifest()
        for item in manifest["files"]:
            item["sha256"] = hashlib.sha256(
                bodies[item["path"]]).hexdigest()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "m.json"
            path.write_text(json.dumps(manifest))

            class FakeResponse(io.BytesIO):
                status = 200
                def __enter__(self):
                    return self
                def __exit__(self, *args):
                    return False

            def fake_urlopen(request, timeout=None):
                name = request.full_url.rsplit("/", 1)[-1]
                # map url -> path via manifest order is ambiguous;
                # fetch_asset uses asset_url(release, path)
                for item in manifest["files"]:
                    if request.full_url.endswith("/" + item["path"]):
                        return FakeResponse(bodies[item["path"]])
                raise AssertionError(f"unexpected url {request.full_url}")

            with mock.patch.object(module, "urlopen", fake_urlopen):
                module.verify_live(RELEASE, manifest_path=path)

    def test_verify_live_fails_on_missing_asset(self):
        manifest = self._manifest()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "m.json"
            path.write_text(json.dumps(manifest))

            def fake_urlopen(request, timeout=None):
                raise OSError("connection refused")

            with mock.patch.object(module, "urlopen", fake_urlopen):
                with self.assertRaises(ValueError):
                    module.verify_live(RELEASE, manifest_path=path)

    def test_verify_live_fails_on_checksum_mismatch(self):
        manifest = {"format": 1, "release": RELEASE,
                    "files": [{"path": "chunks/a.js", "sha256": "0" * 64}]}
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "m.json"
            path.write_text(json.dumps(manifest))

            class FakeResponse(io.BytesIO):
                status = 200
                def __enter__(self):
                    return self
                def __exit__(self, *args):
                    return False

            with mock.patch.object(module, "urlopen",
                                   lambda *a, **k: FakeResponse(b"wrong")):
                with self.assertRaises(ValueError):
                    module.verify_live(RELEASE, manifest_path=path)


class TestGate(unittest.TestCase):
    def _manifest_file(self, tmp, files=None):
        files = files or [{"path": "chunks/a.js", "sha256": "a" * 64}]
        content = {"format": 1, "release": RELEASE, "files": files}
        path = Path(tmp) / "console-assets.json"
        path.write_text(json.dumps(content))
        return path, files

    def _marker_for(self, files):
        return {"format": 1, "release": RELEASE,
                "manifest_sha256": module.marker_digest(files)}

    def _fake_command_writing(self, marker):
        def fake(*args, **kwargs):
            # get-object <bucket> <key> <outfile>
            Path(args[-1]).write_text(json.dumps(marker))
            return "{}"
        return fake

    def _no_network(self):
        class FakeResponse(io.BytesIO):
            status = 200
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False
        # Serve bytes whose sha256 matches each manifest item
        bodies = {}
        def fake_urlopen(request, timeout=None):
            for item in self._current_files:
                if request.full_url.endswith("/" + item["path"]):
                    body = bodies.get(item["path"])
                    if body is None:
                        body = ("body-" + item["path"]).encode()
                        bodies[item["path"]] = body
                        item["sha256"] = hashlib.sha256(body).hexdigest()
                    return FakeResponse(body)
            raise AssertionError(f"unexpected url {request.full_url}")
        return fake_urlopen

    def test_gate_passes_with_marker_manifest_and_live_assets(self):
        with tempfile.TemporaryDirectory() as tmp:
            path, files = self._manifest_file(tmp)
            self._current_files = files
            marker = self._marker_for(files)
            # Recompute digest after urlopen may rewrite hashes —
            # here hashes are fixed up-front so marker matches.
            for item in files:
                item["sha256"] = hashlib.sha256(
                    ("body-" + item["path"]).encode()).hexdigest()
            path.write_text(json.dumps(
                {"format": 1, "release": RELEASE, "files": files}))
            marker = self._marker_for(files)
            with mock.patch.object(module, "command",
                                   self._fake_command_writing(marker)), \
                 mock.patch.object(module, "urlopen", self._no_network()):
                module.gate(RELEASE, "123456789012", path)

    def test_gate_fails_without_marker(self):
        with tempfile.TemporaryDirectory() as tmp:
            path, files = self._manifest_file(tmp)
            self._current_files = files
            def fake(*args, **kwargs):
                raise module.subprocess.CalledProcessError(1, args)
            with mock.patch.object(module, "command", fake):
                with self.assertRaises(SystemExit):
                    module.gate(RELEASE, "123456789012", path)

    def test_gate_fails_on_marker_manifest_mismatch(self):
        with tempfile.TemporaryDirectory() as tmp:
            path, files = self._manifest_file(tmp)
            self._current_files = files
            marker = self._marker_for([{"path": "other.js", "sha256": "0" * 64}])
            with mock.patch.object(module, "command",
                                   self._fake_command_writing(marker)):
                with self.assertRaises(ValueError):
                    module.gate(RELEASE, "123456789012", path)

    def test_gate_fails_when_live_asset_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            path, files = self._manifest_file(tmp)
            self._current_files = files
            marker = self._marker_for(files)
            def fake_urlopen(request, timeout=None):
                raise OSError("connection refused")
            with mock.patch.object(module, "command",
                                   self._fake_command_writing(marker)), \
                 mock.patch.object(module, "urlopen", fake_urlopen):
                with self.assertRaises(ValueError):
                    module.gate(RELEASE, "123456789012", path)


class TestUploadIdempotent(unittest.TestCase):
    """Retry safety: an already-published identical object is
    verified by checksum and skipped; anything else fails."""

    def _existing_objects_command(self, fail_put=True):
        """Simulate S3 where every put is rejected (object
        already exists) and head-object reports the checksum of the
        body that put-object was asked to write."""
        stored = {}

        def fake(*args, **kwargs):
            if "put-object" in args:
                if fail_put:
                    body = Path(args[args.index("--body") + 1])
                    key = args[args.index("--key") + 1]
                    stored[key] = module.base64.b64encode(
                        hashlib.sha256(body.read_bytes()).digest()
                    ).decode("ascii")
                    raise module.subprocess.CalledProcessError(
                        1, args, stderr=b"PreconditionFailed")
                # Successful put: echo back the requested checksum.
                expected = args[args.index("--checksum-sha256") + 1]
                return json.dumps({"ChecksumSHA256": expected})
            if "head-object" in args:
                key = args[args.index("--key") + 1]
                if key in stored:
                    return stored[key] + "\n"
                # Real IAM model: the publisher role has GetObject
                # but NOT ListBucket, so S3 answers 403 — not 404 —
                # for keys that do not exist.
                raise module.subprocess.CalledProcessError(
                    1, args,
                    stderr="An error occurred (AccessDenied) when "
                           "calling the HeadObject operation")
            raise AssertionError(f"unexpected command {args[:3]}")
        return fake

    def test_upload_succeeds_when_objects_already_published(self):
        with tempfile.TemporaryDirectory() as tmp:
            build = make_build(Path(tmp))
            content = module.manifest_for(build, RELEASE)
            with mock.patch.object(
                    module, "command",
                    self._existing_objects_command(fail_put=True)):
                module.upload(build, content, "123456789012", {})

    def test_upload_succeeds_when_put_writes_new_objects(self):
        with tempfile.TemporaryDirectory() as tmp:
            build = make_build(Path(tmp))
            content = module.manifest_for(build, RELEASE)
            with mock.patch.object(
                    module, "command",
                    self._existing_objects_command(fail_put=False)):
                module.upload(build, content, "123456789012", {},
                              workers=4)

    def test_upload_skips_put_when_stored_checksum_matches(self):
        """Head-first fast path: an already-published object is
        verified by HeadObject alone — zero PutObject calls."""
        with tempfile.TemporaryDirectory() as tmp:
            build = make_build(Path(tmp))
            content = module.manifest_for(build, RELEASE)
            static = build / "static"
            stored = {}
            for item in content["files"]:
                body = (static / item["path"]).read_bytes()
                stored[f"assets/{RELEASE}/_next/static/{item['path']}"] = \
                    module.base64.b64encode(
                        hashlib.sha256(body).digest()).decode("ascii")
            puts = []

            def fake(*args, **kwargs):
                if "put-object" in args:
                    puts.append(args)
                    key = args[args.index("--key") + 1]
                    body = Path(args[args.index("--body") + 1])
                    stored[key] = module.base64.b64encode(
                        hashlib.sha256(body.read_bytes()).digest()
                    ).decode("ascii")
                    expected = args[args.index("--checksum-sha256") + 1]
                    return json.dumps({"ChecksumSHA256": expected})
                if "head-object" in args:
                    key = args[args.index("--key") + 1]
                    if key in stored:
                        return stored[key] + "\n"
                    raise module.subprocess.CalledProcessError(
                        1, args, stderr="404 Not Found")
                raise AssertionError(f"unexpected command {args[:3]}")

            with mock.patch.object(module, "command", fake):
                module.upload(build, content, "123456789012", {},
                              workers=4)
            # Only the private marker was PUT; every static asset
            # was verified by HeadObject without a write attempt.
            self.assertEqual(len(puts), 1)
            self.assertTrue(any(module.MARKER_NAME in arg
                                for arg in puts[0]))

    def test_upload_fails_on_head_permission_denied(self):
        """A denied HeadObject AND denied PutObject must fail
        closed — AccessDenied is never treated as verification."""
        with tempfile.TemporaryDirectory() as tmp:
            build = make_build(Path(tmp))
            content = module.manifest_for(build, RELEASE)

            def denied(*args, **kwargs):
                raise module.subprocess.CalledProcessError(
                    1, args,
                    stderr="An error occurred (AccessDenied) when "
                           "calling the HeadObject operation")

            with mock.patch.object(module, "command", denied):
                with self.assertRaises(ValueError):
                    module.upload(build, content, "123456789012", {})

    def test_fresh_publish_succeeds_under_real_iam_model(self):
        """Regression: without s3:ListBucket, HeadObject on a missing
        key returns 403 AccessDenied. The publisher must fall back to
        the conditional PUT (authoritative probe) and succeed — this
        is the fresh-publication path that pure head-first broke."""
        with tempfile.TemporaryDirectory() as tmp:
            build = make_build(Path(tmp))
            content = module.manifest_for(build, RELEASE)
            stored = {}

            def fake(*args, **kwargs):
                if "head-object" in args:
                    key = args[args.index("--key") + 1]
                    if key in stored:
                        return stored[key] + "\n"
                    raise module.subprocess.CalledProcessError(
                        1, args,
                        stderr="An error occurred (AccessDenied) when "
                               "calling the HeadObject operation")
                if "put-object" in args:
                    key = args[args.index("--key") + 1]
                    expected = args[args.index("--checksum-sha256") + 1]
                    stored[key] = expected
                    return json.dumps({"ChecksumSHA256": expected})
                raise AssertionError(f"unexpected command {args[:3]}")

            with mock.patch.object(module, "command", fake):
                module.upload(build, content, "123456789012", {},
                              workers=4)
            self.assertEqual(len(stored), len(content["files"]) + 1)

    def test_post_412_unreadable_object_fails_closed(self):
        """PUT rejected (412) but the winner's object still cannot
        be read (persistent 403): fail closed, never accept."""
        with tempfile.TemporaryDirectory() as tmp:
            build = make_build(Path(tmp))
            content = module.manifest_for(build, RELEASE)

            def fake(*args, **kwargs):
                if "head-object" in args:
                    raise module.subprocess.CalledProcessError(
                        1, args,
                        stderr="An error occurred (AccessDenied) when "
                               "calling the HeadObject operation")
                if "put-object" in args:
                    raise module.subprocess.CalledProcessError(
                        1, args, stderr="PreconditionFailed")
                raise AssertionError(f"unexpected command {args[:3]}")

            with mock.patch.object(module, "command", fake):
                with self.assertRaises(ValueError):
                    module.upload(build, content, "123456789012", {},
                                  workers=1)

    def test_upload_retries_transient_put_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            build = make_build(Path(tmp))
            content = module.manifest_for(build, RELEASE)
            attempts = {"count": 0}

            def flaky(*args, **kwargs):
                if "put-object" in args:
                    attempts["count"] += 1
                    if attempts["count"] == 1:
                        raise module.subprocess.CalledProcessError(
                            1, args, stderr="SlowDown: reduce rate")
                    expected = args[args.index("--checksum-sha256") + 1]
                    return json.dumps({"ChecksumSHA256": expected})
                if "head-object" in args:
                    raise module.subprocess.CalledProcessError(
                        1, args, stderr="404 Not Found")
                raise AssertionError(f"unexpected command {args[:3]}")

            with mock.patch.object(module, "command", flaky), \
                    mock.patch.object(module.time, "sleep"):
                module.upload(build, content, "123456789012", {},
                              workers=1)
            self.assertGreater(attempts["count"], 60)

    def test_upload_rejects_invalid_worker_count(self):
        with tempfile.TemporaryDirectory() as tmp:
            build = make_build(Path(tmp))
            content = module.manifest_for(build, RELEASE)
            with self.assertRaises(ValueError):
                module.upload(build, content, "123456789012", {},
                              workers=0)
            with self.assertRaises(ValueError):
                module.upload(build, content, "123456789012", {},
                              workers=33)

    def test_upload_fails_on_existing_object_checksum_mismatch(self):
        with tempfile.TemporaryDirectory() as tmp:
            build = make_build(Path(tmp))
            content = module.manifest_for(build, RELEASE)

            def corrupt(*args, **kwargs):
                if "put-object" in args:
                    raise module.subprocess.CalledProcessError(1, args)
                if "head-object" in args:
                    return module.base64.b64encode(b"wrong").decode() + "\n"
                raise AssertionError(f"unexpected command {args[:3]}")

            with mock.patch.object(module, "command", corrupt):
                with self.assertRaises(ValueError):
                    module.upload(build, content, "123456789012", {})

    def test_upload_fails_when_put_fails_and_object_absent(self):
        with tempfile.TemporaryDirectory() as tmp:
            build = make_build(Path(tmp))
            content = module.manifest_for(build, RELEASE)

            def denied(*args, **kwargs):
                raise module.subprocess.CalledProcessError(1, args)

            with mock.patch.object(module, "command", denied):
                with self.assertRaises(ValueError):
                    module.upload(build, content, "123456789012", {})


class TestPublisherPermissions(unittest.TestCase):
    """The reviewed publisher policy document must cover every
    object the publisher writes, including the console-assets
    publication marker."""

    def test_permissions_cover_console_marker_and_assets(self):
        doc = json.loads((Path(__file__).with_name(
            "public-publisher-permissions.json")).read_text())
        resources = [r for s in doc["Statement"] for r in
                     (s["Resource"] if isinstance(s["Resource"], list)
                      else [s["Resource"]])]
        self.assertIn(
            "arn:aws:s3:::cloudpilot-prod-build-artifacts/"
            f"candidates/*/{module.MARKER_NAME}", resources)
        self.assertIn(
            "arn:aws:s3:::cloudpilot-prod-static-assets/"
            "assets/*/_next/static/*", resources)

    def test_permissions_grant_checksum_read_for_idempotent_retry(self):
        """put_object_idempotent verifies stored SHA-256 via
        head-object on conditional-put rejection, which requires
        s3:GetObject on the same objects the publisher writes."""
        doc = json.loads((Path(__file__).with_name(
            "public-publisher-permissions.json")).read_text())
        reads = [s for s in doc["Statement"]
                 if s["Action"] == "s3:GetObject"]
        self.assertEqual(len(reads), 1)
        read_resources = reads[0]["Resource"]
        if not isinstance(read_resources, list):
            read_resources = [read_resources]
        self.assertIn(
            "arn:aws:s3:::cloudpilot-prod-build-artifacts/"
            f"candidates/*/{module.MARKER_NAME}", read_resources)
        self.assertIn(
            "arn:aws:s3:::cloudpilot-prod-static-assets/"
            "assets/*/_next/static/*", read_resources)
        # Read statements must not carry the write-only
        # s3:if-none-match condition or every GetObject denies.
        for statement in reads:
            self.assertNotIn("if-none-match",
                             json.dumps(statement.get("Condition", {})))


if __name__ == "__main__":
    unittest.main()
