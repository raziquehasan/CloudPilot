"""Operational overlay manifest regressions. Requires a disposable Linux root."""
import os
from pathlib import Path
import runpy
import tempfile
import unittest

POLICY = runpy.run_path(str(Path(__file__).with_name("cloudpilot-release-console-config.py")))


@unittest.skipUnless(hasattr(os, "geteuid") and os.geteuid() == 0, "Linux root required")
class OperationalOverlayTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.manifest = self.root / "operational-overlays"
        self.env = self.root / "multitenant-hosting.env"
        self.env.write_text(
            "WORKLOAD_HOSTING_ENABLED=true\n"
            "WORKLOAD_MULTI_TENANT_ENABLED=true\n"
            "WORKLOAD_AUTO_PUBLISH_SINCE=2026-12-09T18:26:07Z\n")
        self.env.chmod(0o600)
        self.manifest.write_text(f"{self.env}\n")
        self.manifest.chmod(0o600)

    def overlays(self):
        return POLICY["operational_overlays"](self.manifest)

    def test_missing_manifest_approves_nothing(self):
        self.manifest.unlink()
        self.assertEqual(self.overlays(), [])

    def test_valid_manifest_approves_listed_files(self):
        self.assertEqual(self.overlays(), [str(self.env)])
        other = self.root / "nested" / "extra.env"
        other.parent.mkdir()
        other.write_text("WORKLOAD_HOSTING_ENABLED=false\n")
        other.chmod(0o600)
        self.manifest.write_text(f"{self.env}\n# comment\n\n{other}\n")
        self.assertEqual(self.overlays(), [str(self.env), str(other)])

    def test_rejects_unsafe_manifest_and_entries(self):
        cases = {
            "manifest-mode": lambda: self.manifest.chmod(0o666),
            "manifest-symlink": lambda: (
                self.manifest.rename(self.root / "real-manifest"),
                self.manifest.symlink_to(self.root / "real-manifest")),
            "entry-symlink": lambda: (
                self.env.rename(self.root / "real.env"),
                self.env.symlink_to(self.root / "real.env")),
            "entry-mode": lambda: self.env.chmod(0o620),
            "entry-missing": lambda: self.env.unlink(),
            "outside-root": lambda: self.manifest.write_text("/etc/passwd.env\n"),
            "parent-escape": lambda: self.manifest.write_text(f"{self.root}/../escape.env\n"),
            "not-env": lambda: self.manifest.write_text(f"{self.root}/policy.conf\n"),
            "duplicate": lambda: self.manifest.write_text(f"{self.env}\n{self.env}\n"),
            "malformed": lambda: self.manifest.write_text("not a path\n"),
        }
        for name, apply in cases.items():
            with self.subTest(name=name):
                self.setUp()
                apply()
                with self.assertRaises(ValueError):
                    self.overlays()

    def test_submission_credentials_are_private_phase6_overlays_bound_to_service_role(self):
        path = self.root / "submission-api.env"
        db = "postgresql://cloudpilot_api:pw@127.0.0.1:5433/fixture?schema=public"
        redis = "redis://cloudpilot-api:pw@127.0.0.1:6379/0"
        content = f"DATABASE_URL={db}\nREDIS_URL={redis}\n"
        path.write_text(content)
        path.chmod(0o600)
        approved = POLICY["approved_unit_overlays"]
        merge = POLICY["unit_overlay_assignments"]
        self.assertEqual(approved("api", True, self.manifest), [str(self.env), str(path)])
        self.assertEqual(approved("worker", True, self.manifest), [str(self.env)])
        self.assertEqual(approved("api", False, self.manifest), [str(self.env)])
        self.assertEqual(merge([str(self.env), str(path)], "api", True, self.manifest)["DATABASE_URL"], db)
        for bad in (content.replace("cloudpilot_api", "postgres"),
                    content.replace("cloudpilot-api", "default"),
                    content + "AUTO_RECOVERY_ENABLED=true\n"):
            path.write_text(bad)
            with self.assertRaises(ValueError):
                merge([str(path)], "api", True, self.manifest)
        path.write_text(content)
        path.chmod(0o644)
        with self.assertRaises(ValueError):
            merge([str(path)], "api", True, self.manifest)

    def test_assignments_merge_in_order_and_enforce_workload_keys(self):
        second = self.root / "second.env"
        second.write_text("WORKLOAD_AUTO_PUBLISH_SINCE=2026-12-10T00:00:00Z\n")
        second.chmod(0o600)
        merged = POLICY["operational_assignments"]([self.env, second])
        self.assertEqual(merged["WORKLOAD_HOSTING_ENABLED"], "true")
        self.assertEqual(merged["WORKLOAD_AUTO_PUBLISH_SINCE"], "2026-12-10T00:00:00Z")
        for bad in ("DATABASE_URL=postgresql://x\n", "AUTO_RECOVERY_ENABLED=true\n",
                    "WORKLOAD_BAD\n", "WORKLOAD X=y\n", "WORKLOAD_X=bad value\n"):
            with self.subTest(bad=bad):
                self.env.write_text(bad)
                with self.assertRaises(ValueError):
                    POLICY["operational_assignments"]([self.env])


if __name__ == "__main__":
    unittest.main()
