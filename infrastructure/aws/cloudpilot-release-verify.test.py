"""Verification tests on a disposable Linux runner."""
import concurrent.futures
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

HERE = Path(__file__).absolute().parent


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


verify = load("cloudpilot-release-verify")
evidence = load("cloudpilot-release-evidence")


class VerificationTests(unittest.TestCase):
    def test_console_build_requires_the_explicit_commit_https_and_versioned_cdn(self):
        commit = "a" * 40
        release = f"{commit}-5-1"
        self.assertEqual(verify.console_commit(release), commit)
        with self.assertRaisesRegex(verify.Refusal, "invalid-console-release-id"):
            verify.console_commit(f"{verify.STAGED}-5-1")
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            output = root / "apps/web/.next"
            output.mkdir(parents=True)
            (output / "BUILD_ID").write_text(release)
            config = output / "required-server-files.json"
            config.write_text(json.dumps({"config": {"assetPrefix": f"{verify.CONSOLE_CDN}/assets/{release}"}}))
            provenance = {"frontend_inputs": verify.CONSOLE_ORIGIN}
            verify.verify_console_build(root, release, provenance)
            with self.assertRaisesRegex(verify.Refusal, "frontend-origin-mismatch"):
                verify.verify_console_build(root, release, {"frontend_inputs": "http://localhost:8100"})
            with self.assertRaisesRegex(verify.Refusal, "console-build-id-mismatch"):
                verify.verify_console_build(root, f"{commit}-6-1", provenance)
            config.write_text(json.dumps({"config": {"assetPrefix": ""}}))
            with self.assertRaisesRegex(verify.Refusal, "console-asset-prefix-mismatch"):
                verify.verify_console_build(root, release, provenance)

    def test_only_the_approved_tunnel_origin_allows_http(self):
        for origin in ("http://localhost:8100", "https://api.example.test"):
            verify.verify_frontend_origin(origin, {"frontend_inputs": origin})
        for origin in ("http://127.0.0.1:8100", "http://localhost:8000", "http://api.example.test", "http://localhost:8100/"):
            with self.assertRaisesRegex(verify.Refusal, "unsupported-frontend-origin"):
                verify.verify_frontend_origin(origin, {"frontend_inputs": origin})
        with self.assertRaisesRegex(verify.Refusal, "frontend-origin-mismatch"):
            verify.verify_frontend_origin("http://localhost:8100", {"frontend_inputs": "https://api.example.test"})

    def test_signed_manifest_and_unexpected_inputs(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            root = base / "release"
            root.mkdir()

            def git(*args):
                return subprocess.check_output(["git", *args], cwd=root, stderr=subprocess.DEVNULL)

            git("init")
            (root / "package-lock.json").write_text("{}")
            git("add", "package-lock.json")
            git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture")
            commit = git("rev-parse", "HEAD").decode().strip()
            for name in verify.REQUIRED[1:4]:
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("fixture")
            for name in verify.REQUIRED[-3:]:
                (root / name).mkdir(parents=True, exist_ok=True)
            (root / "node_modules/tool").symlink_to("../package-lock.json")
            provenance = dict.fromkeys(("platform", "node", "npm", "build", "tests", "frontend_inputs"), "fixture")
            manifest, signature, key, pub = [base / name for name in ("manifest", "signature", "key", "pub")]
            manifest.write_text(json.dumps(verify.create_manifest(root, provenance, commit)))
            verify.command(["openssl", "genpkey", "-algorithm", "RSA", "-out", str(key)])
            verify.command(["openssl", "pkey", "-in", str(key), "-pubout", "-out", str(pub)])
            verify.command(["openssl", "dgst", "-sha256", "-sign", str(key), "-out", str(signature), str(manifest)])
            digest = hashlib.sha256(pub.read_bytes()).hexdigest()
            self.assertEqual(verify.verify_manifest(root, manifest, signature, pub, digest, commit), provenance)
            with self.assertRaisesRegex(verify.Refusal, "untrusted-signing-key"):
                verify.verify_manifest(root, manifest, signature, pub, "0" * 64, commit)
            original = manifest.read_bytes()
            manifest.write_bytes(original + b" ")
            with self.assertRaisesRegex(verify.Refusal, "invalid-manifest-signature"):
                verify.verify_manifest(root, manifest, signature, pub, digest, commit)
            manifest.write_bytes(original)
            (root / "extra.sh").write_text("unexpected")
            with self.assertRaisesRegex(verify.Refusal, "manifest-tree-mismatch"):
                verify.verify_manifest(root, manifest, signature, pub, digest, commit)
            (root / "extra.sh").unlink()
            (root / "package-lock.json").write_text("dirty tracked input")
            with self.assertRaisesRegex(verify.Refusal, "tracked-source-mismatch"):
                verify.verify_manifest(root, manifest, signature, pub, digest, commit)
            (root / "untrusted").symlink_to("../key")
            with self.assertRaisesRegex(verify.Refusal, "unsafe-symlink"):
                verify.scan(root)

    @unittest.skipUnless(getattr(os, "geteuid", lambda: -1)() == 0, "requires disposable Linux root")
    def test_signed_recovery_toolkit_is_bound_to_the_existing_application_and_exact_files(self):
        application = "a" * 40
        with tempfile.TemporaryDirectory() as temp:
            parent = Path(temp)
            root = parent / "recovery"
            root.mkdir(mode=0o700)
            for name in verify.RECOVERY_FILES:
                (root / name).write_text(f"fixture {name}")
            manifest = root / verify.RECOVERY_MANIFEST
            signature = root / verify.RECOVERY_SIGNATURE
            manifest.write_text(json.dumps(verify.recovery_manifest(root, application, "b" * 40)))
            private_key, public_key = parent / "offline.key", parent / "trusted.pub"
            verify.command(["openssl", "genpkey", "-algorithm", "RSA", "-out", str(private_key)])
            verify.command(["openssl", "pkey", "-in", str(private_key), "-pubout", "-out", str(public_key)])
            verify.command(["openssl", "dgst", "-sha256", "-sign", str(private_key), "-out", str(signature), str(manifest)])
            digest = hashlib.sha256(public_key.read_bytes()).hexdigest()
            self.assertEqual(verify.verify_recovery_toolkit(root, application, public_key, digest),
                             hashlib.sha256(manifest.read_bytes()).hexdigest())
            with self.assertRaisesRegex(verify.Refusal, "untrusted-signing-key"):
                verify.verify_recovery_toolkit(root, application, public_key, "0" * 64)
            with self.assertRaisesRegex(verify.Refusal, "recovery-toolkit-checksum-or-pin-mismatch"):
                verify.verify_recovery_toolkit(root, "c" * 40, public_key, digest)
            original = manifest.read_bytes()
            manifest.write_bytes(original + b" ")
            with self.assertRaisesRegex(verify.Refusal, "invalid-manifest-signature"):
                verify.verify_recovery_toolkit(root, application, public_key, digest)
            manifest.write_bytes(original)
            (root / "cloudpilot-release-migrate.py").write_text("changed fixture")
            with self.assertRaisesRegex(verify.Refusal, "recovery-toolkit-checksum-or-pin-mismatch"):
                verify.verify_recovery_toolkit(root, application, public_key, digest)
            (root / "unsigned.py").write_text("unexpected fixture")
            with self.assertRaisesRegex(verify.Refusal, "unexpected-recovery-toolkit-files"):
                verify.verify_recovery_toolkit(root, application, public_key, digest)

    def test_configuration_precedence_defaults_and_unsupported_syntax(self):
        result = verify.resolve("FLAG=true", ["FLAG=false", "FLAG=0"], ["FLAG=1", "OTHER=yes"])
        self.assertFalse(verify.boolean(result, "FLAG", True))
        self.assertTrue(verify.boolean(result, "ABSENT", True))
        self.assertEqual(verify.resolve("FLAG=true", [], ["FLAG=0"], ["FLAG"])["FLAG"], "0")
        with self.assertRaisesRegex(verify.Refusal, "^unsupported-environment-syntax$"):
            verify.assignments('SECRET="private value"')
        values = {"DATABASE_URL": "postgresql://fixture@localhost/db", "REDIS_URL": "redis://localhost/0"}
        verify.check_effective(values, values, values, values, set())
        with self.assertRaisesRegex(verify.Refusal, "unsafe-feature-policy"):
            verify.check_effective({**values, "AWS_INVENTORY_ENABLED": "1"}, values, values, values, set())

    def test_inventory_preserves_bytes_metadata_and_links(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            private = root / "private"
            private.mkdir(mode=0o700)
            incident = root / "incident"
            incident.mkdir()
            original = incident / "original"
            original.write_bytes(b"private contents")
            os.link(original, incident / "alias")
            (incident / "symlink").symlink_to("/unknown-secret-path")
            before = original.stat()
            with patch.object(verify, "INCIDENT_PATHS", (incident,)):
                verify.inventory(private / "inventory.json")
                with self.assertRaises(FileExistsError):
                    verify.inventory(private / "inventory.json")
            result = (private / "inventory.json").read_text()
            listing = json.loads(result)[str(incident)]
            self.assertEqual(listing["original"]["inode"], listing["alias"]["inode"])
            self.assertEqual(listing["symlink"]["review"], "unexpected-symlink")
            self.assertNotIn("private contents", result)
            self.assertNotIn("unknown-secret-path", result)
            after = original.stat()
            self.assertTrue(verify.same_inode(before, after))
            self.assertEqual(before.st_atime_ns, after.st_atime_ns)

    def test_actual_kernel_permissions_and_supplementary_group(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            root.chmod(0o755)
            artifact = root / "artifact"
            artifact.write_text("fixture")
            os.chown(artifact, 0, 65533)
            artifact.chmod(0o640)
            probe = [(str(artifact), os.R_OK, os.W_OK)]
            verify.permission_probe(65534, 65534, [65533], probe)
            with self.assertRaisesRegex(verify.Refusal, "filesystem-permission-mismatch"):
                verify.permission_probe(65534, 65534, [], probe)
            if shutil.which("setfacl"):
                subprocess.run(["setfacl", "-m", "u:65534:rw", artifact], check=True)
                with self.assertRaisesRegex(verify.Refusal, "filesystem-permission-mismatch"):
                    verify.permission_probe(65534, 65534, [], probe)

    def test_forwarding_order_and_missing_dependency_observation(self):
        rules = ("*security\n:FORWARD ACCEPT [0:0]\nCOMMIT\n"
                 "*filter\n:FORWARD DROP [0:0]\n-A FORWARD -j DOCKER-USER\n"
                 "-A DOCKER-USER -d 169.254.169.254/32 -j DROP\n"
                 "-A DOCKER-USER -j RETURN\nCOMMIT\n")
        evidence.docker_forwarding(rules)
        invalid_rules = ("*filter\n:FORWARD DROP [0:0]\n-A FORWARD -j ACCEPT\n"
                         "-A FORWARD -j DOCKER-USER\n"
                         "-A DOCKER-USER -d 169.254.169.254/32 -j DROP\n"
                         "-A DOCKER-USER -j RETURN\nCOMMIT\n")
        with self.assertRaisesRegex(evidence.Refusal, "docker-forwarding-order"):
            evidence.docker_forwarding(invalid_rules)
        with patch.object(evidence, "scope_identity", return_value={"fixture": True}):
            with self.assertRaisesRegex(evidence.Refusal, "authoritative-container-health-unavailable"):
                evidence.dependency_check()


@unittest.skipUnless(os.environ.get("CLOUDPILOT_DISPOSABLE_FIXTURE") == "yes", "disposable Postgres required")
class BarrierTests(unittest.TestCase):
    def test_close_waits_then_late_producer_is_refused(self):
        args = ["psql", "-XqAt", "-h", "127.0.0.1", "-p", os.environ["FIXTURE_POSTGRES_PORT"],
                "-U", "postgres", "-d", "fixture", "-v", "ON_ERROR_STOP=1"]
        base_env = dict(os.environ, PGPASSWORD="fixture-admin")

        def query(sql, name="barrier-test"):
            return subprocess.check_output(args, input=sql, text=True,
                                           env=dict(base_env, PGAPPNAME=name), timeout=10).strip()

        def wait_for(name, event):
            for _ in range(100):
                result = query(f"SELECT count(*) FROM pg_stat_activity WHERE application_name='{name}' "
                               f"AND wait_event_type='{event}';")
                if result == "1":
                    return
                time.sleep(0.02)
            self.fail("fixture did not reach expected lock state")

        query((HERE / "cloudpilot-maintenance-prototype.sql").read_text())
        self.assertEqual(query("BEGIN; SELECT fixture_accept(8); ROLLBACK;"), "t")
        self.assertEqual(query("SELECT count(*) FROM fixture_outbox;"), "0")
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            inflight = pool.submit(query, "BEGIN; SELECT fixture_accept(1); SELECT pg_sleep(3); COMMIT;", "inflight")
            wait_for("inflight", "Timeout")
            close = pool.submit(query, "SELECT fixture_close();", "close")
            wait_for("close", "Lock")
            self.assertEqual(query("SELECT fixture_accept(2);"), "f")
            self.assertEqual(inflight.result().splitlines()[0], "t")
            close.result()
        self.assertEqual(query("SELECT fixture_accept(4);"), "f")
        self.assertEqual(query("SELECT count(*) FROM fixture_work;"), "1")
        self.assertEqual(query("SELECT work_id FROM fixture_outbox;"), "1")
        # A writer with table privileges bypasses the function by design.
        query("INSERT INTO fixture_work VALUES (3);")
        self.assertEqual(query("SELECT count(*) FROM fixture_work;"), "2")


if __name__ == "__main__":
    unittest.main()
