"""Verification tests on a disposable Linux runner."""
import concurrent.futures
from contextlib import ExitStack
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

HERE = Path(__file__).absolute().parent


def load(name, directory=HERE):
    spec = importlib.util.spec_from_file_location(name, directory / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


verify = load("cloudpilot-release-verify")
evidence = load("cloudpilot-release-evidence")


class VerificationTests(unittest.TestCase):

    @unittest.skipUnless(
        getattr(os, "geteuid", lambda: -1)() == 0,
        "requires disposable Linux root"
    )
    def test_persona_signed_policy_and_audience_isolation(self):
        release = "a" * 40 + "-5-1"

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            directory = root / "approval"
            directory.mkdir(mode=0o700)

            manifest = root / "manifest.json"
            manifest.write_text("{}")

            key = root / "fixture.key"
            pub = root / "fixture.pub"

            verify.command([
                "openssl", "genpkey", "-algorithm", "RSA",
                "-out", str(key)
            ])
            verify.command([
                "openssl", "pkey", "-in", str(key),
                "-pubout", "-out", str(pub)
            ])

            signer_digest = hashlib.sha256(
                pub.read_bytes()
            ).hexdigest()

            def agent(name):
                return {
                    "agentId": name + "-agent",
                    "versionId": name + "-version",
                    "projectId": name + "-project",
                    "credentialId": name + "-credential",
                    "version": 1,
                    "snapshotSha256": "b" * 64,
                    "baseUrl": "https://persona.example.test",
                    "reviewReference": name + "." + name + "-review",
                }

            policy = {
                "format": "phase6.1-persona-v1",
                "releaseId": release,
                "manifestSha256": hashlib.sha256(
                    manifest.read_bytes()
                ).hexdigest(),
                "dashboard": agent("dashboard"),
                "public": agent("public"),
            }

            policy_file = directory / "policy.json"
            signature = directory / "policy.sig"

            def sign():
                policy_file.write_text(json.dumps(policy))
                policy_file.chmod(0o600)
                verify.command([
                    "openssl", "dgst", "-sha256",
                    "-sign", str(key),
                    "-out", str(signature),
                    str(policy_file)
                ])
                signature.chmod(0o600)
                return hashlib.sha256(
                    policy_file.read_bytes()
                ).hexdigest()

            def approve(digest, audience="dashboard",
                        signer=signer_digest, target=release):
                return verify.persona_policy(
                    directory, target, manifest, pub,
                    signer, digest, audience
                )

            digest = sign()

            self.assertEqual(
                approve(digest)["audience"], "dashboard"
            )
            self.assertEqual(
                approve(digest, "public")["audience"], "public"
            )

            with self.assertRaisesRegex(
                verify.Refusal, "persona-approval-digest"
            ):
                approve("0" * 64)

            with self.assertRaisesRegex(
                verify.Refusal, "persona-policy-signature"
            ):
                approve(digest, signer="0" * 64)

            with self.assertRaisesRegex(
                verify.Refusal, "persona-release-binding"
            ):
                approve(digest, target="c" * 40 + "-5-1")

            # A copied approval has the wrong audience reference.
            policy["public"] = dict(policy["dashboard"])
            with self.assertRaisesRegex(
                verify.Refusal, "persona-agent-approval"
            ):
                approve(sign())

            # Valid audience references must not bypass isolation.
            for field in ("agentId", "credentialId"):
                with self.subTest(shared_field=field):
                    policy["public"] = agent("public")
                    policy["public"][field] = policy["dashboard"][field]
                    with self.assertRaisesRegex(
                        verify.Refusal, "persona-approval-isolation"
                    ):
                        approve(sign())

            # Empty audience reference suffix must also be refused.
            policy["public"] = agent("public")
            policy["public"]["reviewReference"] = "public."
            with self.assertRaisesRegex(
                verify.Refusal, "persona-agent-approval"
            ):
                approve(sign())

            policy["public"] = None
            with self.assertRaisesRegex(
                verify.Refusal, "persona-audience-unapproved"
            ):
                approve(sign(), "public")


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
        application = "6bb5c61f4e402bbae96d31716fdf17f250547e55"
        with tempfile.TemporaryDirectory() as temp:
            parent = Path(temp)
            root = parent / "recovery"
            root.mkdir(mode=0o700)
            for name in verify.RECOVERY_FILES:
                shutil.copyfile(HERE / name, root / name)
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
            for name in ("submission-database-check.sql", "cloudpilot-submission-redis.py",
                         "cloudpilot-persona-redis-acl.py", "cloudpilot-release-migrate.py"):
                with self.subTest(dependency=name):
                    dependency = root / name
                    contents = dependency.read_bytes()
                    dependency.unlink()
                    with self.assertRaisesRegex(verify.Refusal, "unexpected-recovery-toolkit-files"):
                        verify.verify_recovery_toolkit(root, application, public_key, digest)
                    with self.assertRaises(FileNotFoundError):
                        verify.recovery_manifest(root, application, "b" * 40)
                    dependency.write_bytes(contents + b"\n# changed fixture\n")
                    with self.assertRaisesRegex(verify.Refusal, "recovery-toolkit-checksum-or-pin-mismatch"):
                        verify.verify_recovery_toolkit(root, application, public_key, digest)
                    dependency.write_bytes(contents)
            for name in ("unsigned.py", ".git"):
                extra = root / name
                extra.write_text("unexpected fixture")
                with self.assertRaisesRegex(verify.Refusal, "unexpected-recovery-toolkit-files"):
                    verify.verify_recovery_toolkit(root, application, public_key, digest)
                extra.unlink()
            self.assertEqual(verify.verify_recovery_toolkit(root, application, public_key, digest),
                             hashlib.sha256(original).hexdigest())

    @unittest.skipUnless(getattr(os, "geteuid", lambda: -1)() == 0
                         and os.getenv("CLOUDPILOT_DISPOSABLE_FIXTURE") == "yes"
                         and os.getenv("FIXTURE_POSTGRES_PORT") and os.getenv("FIXTURE_SUBMISSION_REDIS_PORT"),
                         "requires disposable Linux root, PostgreSQL and ACL-backed Redis")
    def test_signed_package_observes_real_submission_barrier(self):
        application = "6bb5c61f4e402bbae96d31716fdf17f250547e55"
        pg_port = int(os.environ["FIXTURE_POSTGRES_PORT"])
        redis_port = int(os.environ["FIXTURE_SUBMISSION_REDIS_PORT"])
        database = "recovery_submission_fixture"

        def sql(statement, db=database):
            return subprocess.run(["psql", "-XqAt", "-h", "127.0.0.1", "-p", str(pg_port),
                                   "-U", "postgres", "-d", db, "-v", "ON_ERROR_STOP=1"],
                                  input=statement, text=True, capture_output=True, check=True, timeout=30,
                                  env=dict(os.environ, PGPASSWORD="fixture-admin")).stdout.strip()

        sql(f"CREATE DATABASE {database};", "fixture")
        self.addCleanup(sql, f"DROP DATABASE {database};", "fixture")
        for migration in sorted((HERE.parents[1] / "packages/database/prisma/migrations").glob("*/migration.sql")):
            sql(migration.read_text(encoding="utf-8"))
        for name in ("roles", "fence"):
            sql((HERE / f"submission-database-{name}.sql").read_text())
        sql("""
ALTER ROLE cloudpilot_api LOGIN;
ALTER ROLE cloudpilot_worker LOGIN;
CREATE ROLE recovery_observer LOGIN PASSWORD 'fixture-observer';
GRANT SELECT ON maintenance_admission, submission_fence TO recovery_observer;
GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO recovery_observer;
UPDATE maintenance_admission SET epoch = 24 WHERE singleton;
UPDATE submission_fence SET sealed = true WHERE singleton;
""")
        oid, system_id = map(int, sql("SELECT oid || '|' || (SELECT system_identifier FROM pg_control_system()) "
                                      "FROM pg_database WHERE datname=current_database();").split("|"))
        target = dict(port=pg_port, database=database, database_oid=oid, system_identifier=system_id,
                      admission_epoch=24, api_db_role="cloudpilot_api", worker_db_role="cloudpilot_worker")
        scope = dict(redis_port=redis_port, redis_db=0, redis_prefix="recovery-fixture", redis_username="fixture_reader")
        redis = ["redis-cli", "-h", "127.0.0.1", "-p", str(redis_port)]
        for user in ("fixture_admin", "cloudpilot-api", "cloudpilot-worker", "fixture_reader"):
            subprocess.run([*redis, "ACL", "SETUSER", user, "on", f">fixture-{user}"], check=True, capture_output=True)
        subprocess.run([*redis, "ACL", "SETUSER", "fixture_admin", "allkeys", "allchannels", "+@all"],
                       check=True, capture_output=True)
        subprocess.run([*redis, "ACL", "SETUSER", "default", "reset"], check=True, capture_output=True)

        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory)
            package = parent / "toolkit"
            package.mkdir(mode=0o700)
            for name in verify.RECOVERY_FILES:
                shutil.copyfile(HERE / name, package / name)
            verifier = ["python3", "-I", str(package / "cloudpilot-release-verify.py")]
            manifest = package / verify.RECOVERY_MANIFEST
            manifest.write_bytes(verify.command([*verifier, "recovery-manifest", str(package), application, "b" * 40]))
            private, public = parent / "private.key", parent / "public.pem"
            verify.command(["openssl", "genpkey", "-algorithm", "RSA", "-out", str(private)])
            verify.command(["openssl", "pkey", "-in", str(private), "-pubout", "-out", str(public)])
            verify.command(["openssl", "dgst", "-sha256", "-sign", str(private), "-out",
                            str(package / verify.RECOVERY_SIGNATURE), str(manifest)])
            digest = hashlib.sha256(public.read_bytes()).hexdigest()
            self.assertEqual(verify.command([*verifier, "verify-recovery-toolkit", str(package), application,
                                             str(public), digest]).decode().strip(), hashlib.sha256(manifest.read_bytes()).hexdigest())

            profile = parent / "submission-redis.json"
            profile.write_text(json.dumps(dict(admin_url=f"redis://fixture_admin:fixture-fixture_admin@127.0.0.1:{redis_port}/0",
                                               observer="fixture_reader", persona=None, queue_prefix=scope["redis_prefix"],
                                               log_prefix="fixture-logs")))
            service, password = parent / "pg_service", parent / "pgpass"
            service.write_text(f"[cloudpilot-release-observer]\nhost=127.0.0.1\nport={pg_port}\n"
                               f"dbname={database}\nuser=recovery_observer\n")
            password.write_text(f"127.0.0.1:{pg_port}:{database}:recovery_observer:fixture-observer\n")
            (parent / "migration.json").write_text(json.dumps(target))
            for path in (profile, service, password, parent / "migration.json"):
                path.chmod(0o600)
            redis_tool = ["python3", "-I", str(package / "cloudpilot-submission-redis.py")]
            verify.command([*redis_tool, "apply", "sealed", str(profile)])
            packaged = load("cloudpilot-release-evidence", package)
            real_run = packaged.run
            ingress = "cloudpilot submission ingress sealed\n503"
            dispatch = "cloudpilot isolated dispatch sealed\n503"

            def host_probe(args, *a, **kw):
                if args[0] == "getent":
                    return "docker:x:999:"
                if args[0] == "runuser":
                    return ""
                if args[0] == "curl":
                    return ingress if "--resolve" in args else dispatch
                return real_run(args, *a, **kw)

            def unit_environment(unit, keys):
                role = unit.removeprefix("cloudpilot-").removesuffix(".service")
                return dict(DATABASE_URL=f"postgresql://cloudpilot_{role}:fixture@127.0.0.1:{pg_port}/{database}",
                            REDIS_URL=f"redis://cloudpilot-{role}:fixture@127.0.0.1:{redis_port}/0",
                            QUEUE_PREFIX=scope["redis_prefix"], BUILD_EXECUTOR="isolated", RUNTIME_EXECUTOR="isolated",
                            ISOLATED_BUILD_BACKEND_URL="http://172.31.14.213:18090",
                            ISOLATED_RUNTIME_BACKEND_URL="http://172.31.14.213:18090")

            with ExitStack() as stack:
                for name, value in dict(PHASE6=True, PG_SERVICE=service, PG_PASS=password, CONSOLE_INPUTS=parent,
                                        SUBMISSION_REDIS_PROFILE=profile).items():
                    stack.enter_context(patch.object(packaged, name, value))
                stack.enter_context(patch.object(packaged, "rehearsal_run_id", return_value=None))
                stack.enter_context(patch.object(packaged, "unit_dependency_environment", side_effect=unit_environment))
                stack.enter_context(patch.object(packaged, "unit_property", return_value="0"))
                stack.enter_context(patch.object(packaged, "isolated_upstream_unreachable"))
                stack.enter_context(patch.object(packaged, "run", side_effect=host_probe))
                for mode in ("recover-migration", "resume", "rollback"):
                    packaged.live_submission_barrier(mode, scope)
                with self.assertRaisesRegex(packaged.Refusal, "redis-submission-target-mismatch"):
                    packaged.live_submission_barrier("recover-migration", dict(scope, redis_port=redis_port + 1))
                dispatch = "unexpected dispatch response"
                with self.assertRaisesRegex(packaged.Refusal, "isolated-dispatch-unsealed"):
                    packaged.live_submission_barrier("recover-migration", scope)
                dispatch = "cloudpilot isolated dispatch sealed\n503"
                verify.command([*redis_tool, "apply", "open", str(profile)])
                with self.assertRaisesRegex(packaged.Refusal, "observer-command-failed"):
                    packaged.live_submission_barrier("recover-migration", scope)
                verify.command([*redis_tool, "apply", "sealed", str(profile)])
                sql("UPDATE submission_fence SET sealed = false WHERE singleton;")
                with self.assertRaisesRegex(packaged.Refusal, "database-submission-fence-unverified"):
                    packaged.live_submission_barrier("recover-migration", scope)
                sql("UPDATE maintenance_admission SET open = true WHERE singleton;")
                with self.assertRaisesRegex(packaged.Refusal, "database-submission-fence-unverified"):
                    packaged.live_submission_barrier("recover-migration", scope)
                (parent / "migration.json").write_text(json.dumps(dict(target, database_oid=oid + 1)))
                with self.assertRaisesRegex(packaged.Refusal, "observer-database-identity-mismatch"):
                    packaged.live_submission_barrier("recover-migration", scope)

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
        activated = {"api": {"MANUAL_RECOVERY_ENABLED": "true"},
                     "worker": {"MANUAL_RECOVERY_ENABLED": "true",
                                "HEALTH_MONITORING_ENABLED": "true"}}
        api = {**values, "MANUAL_RECOVERY_ENABLED": "true"}
        worker = {**values, "MANUAL_RECOVERY_ENABLED": "true", "HEALTH_MONITORING_ENABLED": "true"}
        verify.check_effective(api, worker, values, values, set(), activated)
        with self.assertRaisesRegex(verify.Refusal, "unsafe-feature-policy"):
            verify.check_effective({**api, "MANUAL_RECOVERY_ENABLED": "false"}, worker,
                                   values, values, set(), activated)
        with self.assertRaisesRegex(verify.Refusal, "unsafe-feature-policy"):
            verify.check_effective(api, {**worker, "AUTO_RECOVERY_ENABLED": "true"},
                                   values, values, set(), activated)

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


@unittest.skipUnless(getattr(os, "geteuid", lambda: -1)() == 0, "requires disposable Linux root")
class TrustRotationTests(unittest.TestCase):
    application = verify.ROTATION_APPLICATION
    toolkit_commit = "a" * 40

    @classmethod
    def setUpClass(cls):
        base = tempfile.TemporaryDirectory()
        cls.addClassCleanup(base.cleanup)
        cls.keys = Path(base.name)
        for name, bits in (("old", 2048), ("new", 3072), ("other", 3072)):
            key = cls.keys / f"{name}.key"
            verify.command(["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt", f"rsa_keygen_bits:{bits}",
                            "-out", str(key)])
            verify.command(["openssl", "pkey", "-in", str(key), "-pubout", "-out", str(cls.keys / f"{name}.pub")])

    @staticmethod
    def write(path, data):
        path.write_bytes(data)
        path.chmod(0o600)

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        self.state, self.inputs, self.toolkit, self.package = (root / name for name in ("state", "inputs", "tool", "plan"))
        for directory in (self.state, self.inputs, self.toolkit, self.package):
            directory.mkdir(mode=0o700)
        for name in verify.TRANSACTION_FILES:
            self.write(self.state / name, f"original {name}\n".encode())
        self.write(self.state / "prepared", f"phase6-{self.application}-fingerprint-v2\n".encode())
        self.write(self.state / "fingerprint-key", b"1" * 64 + b"\n")
        for name in ("interruption-started", "migration-started"):
            self.write(self.state / name, b"")
        self.app_manifest = self.inputs / "manifest.json"
        self.write(self.app_manifest, b"independently verified fixture manifest")
        digest = hashlib.sha256(self.app_manifest.read_bytes()).hexdigest()
        guard = patch.object(verify, "ROTATION_MANIFEST_SHA256", digest)
        guard.start()
        self.addCleanup(guard.stop)
        old = (self.keys / "old.pub").read_bytes()
        self.write(self.inputs / "signing.pub", old)
        self.write(self.inputs / "signing.sha256", hashlib.sha256(old).hexdigest().encode() + b"\n")
        self.sign("old", self.app_manifest, self.inputs / "manifest.sig")
        for name in verify.RECOVERY_FILES:
            self.write(self.toolkit / name, f"fixture {name}".encode())
        self.toolkit_manifest = self.toolkit / verify.RECOVERY_MANIFEST
        self.write(self.toolkit_manifest,
                   json.dumps(verify.recovery_manifest(self.toolkit, self.application, self.toolkit_commit)).encode())
        self.context, _ = verify.rotation_context(self.state, self.inputs, self.application)
        self.record = dict(self.context, format="phase6-trust-rotation-v1", review_base_commit=verify.ROTATION_REVIEW_BASE,
                           toolkit_commit=self.toolkit_commit, reference="fixture-independent-approval",
                           toolkit_manifest_sha256=hashlib.sha256(self.toolkit_manifest.read_bytes()).hexdigest())
        self.prepare("new")

    def sign(self, signer, manifest, output):
        verify.command(["openssl", "dgst", "-sha256", "-sign", str(self.keys / f"{signer}.key"),
                        "-out", str(output), str(manifest)])
        output.chmod(0o600)

    def write_authorization(self):
        authorization = json.dumps(self.record, sort_keys=True).encode()
        self.write(self.package / "authorization.json", authorization)
        return hashlib.sha256(authorization).hexdigest()

    def prepare(self, signer):
        public = (self.keys / f"{signer}.pub").read_bytes()
        self.write(self.package / "signing.pub", public)
        self.record["new_signer_sha256"] = hashlib.sha256(public).hexdigest()
        self.approval = self.write_authorization()
        self.sign(signer, self.app_manifest, self.package / "application.sig")
        self.sign(signer, self.toolkit_manifest, self.toolkit / verify.RECOVERY_SIGNATURE)

    def verify(self, approval=None):
        return verify.verify_rotation(self.state, self.inputs, self.toolkit, self.application,
                                      self.package, approval if approval is not None else self.approval)

    def test_exact_artifacts_and_independent_approval_are_required(self):
        self.assertEqual(self.verify()[:2], (self.approval, self.record["toolkit_manifest_sha256"]))
        independently_retained = self.approval
        self.prepare("other")  # Even a consistent replacement with both signatures needs new approval.
        with self.assertRaisesRegex(verify.Refusal, "rotation-approval-digest-mismatch"):
            self.verify(independently_retained)
        self.prepare("old")
        with self.assertRaisesRegex(verify.Refusal, "rotation-requires-rsa-3072"):
            self.verify()
        self.prepare("new")
        self.sign("other", self.app_manifest, self.package / "application.sig")
        with self.assertRaisesRegex(verify.Refusal, "invalid-manifest-signature"):
            self.verify()
        self.prepare("new")
        self.sign("other", self.toolkit_manifest, self.toolkit / verify.RECOVERY_SIGNATURE)
        with self.assertRaisesRegex(verify.Refusal, "invalid-manifest-signature"):
            self.verify()
        self.prepare("new")
        self.record["toolkit_commit"] = "b" * 40
        with self.assertRaisesRegex(verify.Refusal, "rotation-reviewed-toolkit-mismatch"):
            self.verify(self.write_authorization())

    def test_approval_replay_and_wrong_production_manifest_are_rejected(self):
        original = self.state / "fingerprint-key"
        self.write(original, b"2" * 64 + b"\n")
        with self.assertRaisesRegex(verify.Refusal, "rotation-authorization-context-mismatch"):
            self.verify()
        self.write(original, b"1" * 64 + b"\n")
        self.write(self.app_manifest, b"unapproved manifest")
        self.sign("new", self.app_manifest, self.package / "application.sig")
        with self.assertRaisesRegex(verify.Refusal, "rotation-application-manifest-pin-mismatch"):
            self.verify()

    def test_original_key_cannot_be_reauthorized_and_staging_must_be_private(self):
        public = (self.keys / "new.pub").read_bytes()
        self.write(self.inputs / "signing.pub", public)
        self.write(self.inputs / "signing.sha256", hashlib.sha256(public).hexdigest().encode() + b"\n")
        self.record["original_signer_sha256"] = self.record["new_signer_sha256"]
        self.approval = self.write_authorization()
        with self.assertRaisesRegex(verify.Refusal, "rotation-signer-must-change"):
            self.verify()
        self.package.chmod(0o755)
        with self.assertRaisesRegex(verify.Refusal, "unsafe-rotation-directory"):
            self.verify()
        self.package.chmod(0o700)
        (self.package / "application.sig").chmod(0o644)
        with self.assertRaisesRegex(verify.Refusal, "unsafe-rotation-file"):
            self.verify()

    def test_activation_is_atomic_auditable_and_preserves_original_inputs(self):
        state_before = {path: path.read_bytes() for path in self.state.iterdir()}
        inputs_before = {path: path.read_bytes() for path in self.inputs.iterdir()}
        active = self.state / verify.ROTATION_DIRECTORY
        approval, toolkit, payload = self.verify()
        args = SimpleNamespace(action="rotation-current", state=self.state, inputs=self.inputs,
                               application=self.application, toolkit=self.toolkit)
        with self.assertRaisesRegex(verify.Refusal, "rotation-required"):
            verify.rotation_command(args)
        with patch.object(verify.os, "rename", side_effect=OSError):
            with self.assertRaises(OSError):
                verify.activate_rotation(self.state, approval, payload)
        self.assertEqual(set(self.state.iterdir()), set(state_before))
        self.assertFalse(active.exists())
        verify.activate_rotation(self.state, approval, payload)
        self.assertEqual(verify.verify_rotation(self.state, self.inputs, self.toolkit, self.application, active)[:2],
                         (approval, toolkit))
        self.assertEqual({path: path.read_bytes() for path in state_before}, state_before)
        self.assertEqual({path: path.read_bytes() for path in inputs_before}, inputs_before)
        with self.assertRaisesRegex(verify.Refusal, "rotation-already-activated"):
            verify.activate_rotation(self.state, approval, payload)
        (active / verify.ROTATION_AUDIT).unlink()
        with self.assertRaisesRegex(verify.Refusal, "unexpected-rotation-files"):
            verify.rotation_command(args)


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
