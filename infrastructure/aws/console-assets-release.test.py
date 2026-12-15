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
    def test_gate_requires_marker(self):
        def fake_command(*args, **kwargs):
            raise module.subprocess.CalledProcessError(1, args)
        with mock.patch.object(module, "command", fake_command):
            with self.assertRaises(module.subprocess.CalledProcessError):
                module.gate(RELEASE, "123456789012")

    def test_gate_passes_when_marker_exists(self):
        with mock.patch.object(module, "command", lambda *a, **k: "{}"):
            module.gate(RELEASE, "123456789012")


if __name__ == "__main__":
    unittest.main()
