#!/usr/bin/env python3
"""Disposable signed handoff, journal and dispatch proxy integration fixtures."""
import contextlib
import copy
import hashlib
import http.client
import json
import os
from pathlib import Path
import runpy
import shutil
import socket
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
module = runpy.run_path(str(HERE / "cloudpilot-backend-handoff.py"))
advance, authorize, validate, Refusal, Journal = (
    module[name] for name in ("advance", "authorize", "validate_containers", "Refusal", "Journal")
)
GLOBALS = advance.__globals__
NOW = int(time.time())
PRIOR, CANDIDATE = "1" * 64, "2" * 64


class Interrupted(BaseException):
    """Simulate process loss after the supervisor pin reached disk."""


class FixtureHost:
    def __init__(self, test):
        self.test = test
        self.selection, self.running = PRIOR, {PRIOR}
        self.trace = []
        self.unhealthy = None
        self.interrupt_pin = False
        self.fail_start = False

    def inspect(self, ids):
        return [
            {"Id": item, "Name": "/cloudpilot-backend-" + item[:12],
             "State": {"Running": item in self.running, "Paused": False, "Restarting": False},
             "Config": {"Env": ["BACKEND_ID=fixture"], "User": "10001"},
             "HostConfig": {"PortBindings": module["PORT"], "RestartPolicy": {"Name": "no"}},
             "NetworkSettings": {"Networks": {"bridge": {"IPAMConfig": None}}},
             "Mounts": [{"Type": "bind", "Source": str(root), "Destination": str(root), "RW": True}
                        for root in module["MOUNTS"]]}
            for item in ids
        ]

    def writers(self, allowed):
        if len(self.running) > 1 or not self.running <= allowed:
            raise Refusal("another-backend-writer")

    def unit(self, scope):
        return self.selection, "active" if self.running else "inactive", "1" if self.running else "0", "no"

    def enter(self, tx):
        if self.test.open.exists():
            raise Refusal("dispatch-open")
        if not self.test.block.exists():
            self.test.block.write_text(tx)
        self.sealed(tx)

    def sealed(self, tx):
        self.test.assertFalse(self.test.open.exists())
        self.test.assertEqual(self.test.block.read_text(), tx)

    def leave(self, tx):
        self.sealed(tx)
        self.test.block.unlink()

    def service(self, action):
        tx = self.test.scope["transaction"]
        self.sealed(tx)
        self.trace.append((action, self.selection))
        if action == "stop":
            self.running.discard(self.selection)
        else:
            last = self.test.journal.load()["last"]
            self.test.assertFalse(last["complete"])
            self.test.assertEqual(last["target"], self.selection)
            self.test.assertEqual(last["scope"]["transaction"], tx)
            self.writers(set())
            if self.fail_start:
                raise OSError("fixture start failure")
            self.running.add(self.selection)

    def pin(self, scope, allowed, target):
        self.test.assertIn(self.selection, allowed)
        self.writers(set())
        self.selection = target
        if self.interrupt_pin:
            self.interrupt_pin = False
            raise Interrupted()

    def ready(self, target, tx):
        self.sealed(tx)
        self.writers({target})
        self.test.assertEqual(self.running, {target})
        if target == self.unhealthy:
            raise Refusal("backend-readiness-timeout")


class StagingHost(FixtureHost):
    def __init__(self, test):
        super().__init__(test)
        self.prior, = super().inspect([PRIOR])
        self.prior["Config"]["Image"] = "fixture@prior"
        self.prior["Config"]["Env"] += [key + "=fixture-secret-" + key for key in
                                        ("BUILD_TOKEN", "RUNTIME_TOKEN", "RELEASE_OBSERVER_TOKEN")]
        self.prior["HostConfig"].update(NetworkMode="bridge", Memory=100_000_000)
        self.candidate = None
        self.interrupt = False
        self.change_candidate = False
        self.creates = 0

    def dispatch_sealed(self):
        if self.test.open.exists():
            raise Refusal("dispatch-open")

    def candidate_row(self):
        row = copy.deepcopy(self.prior)
        row.update(Id=CANDIDATE, Name="/cloudpilot-backend-" + "f" * 40, RestartCount=0)
        row["Config"]["Image"] = "fixture@" + "f" * 40
        row["State"].update(Running=False, Status="created")
        if self.change_candidate:
            row["Config"]["Env"][-1] = "RELEASE_OBSERVER_TOKEN=unexpected"
        return row

    def inspect(self, ids):
        known = {PRIOR: self.prior}
        if self.candidate:
            known[self.candidate["Id"]] = self.candidate
        return [copy.deepcopy(known[item]) if item in known else super(StagingHost, self).inspect([item])[0]
                for item in ids]

    def state_consumers(self):
        return self.inspect([PRIOR] + ([self.candidate["Id"]] if self.candidate else []))

    def named_candidate(self, name):
        return self.candidate["Id"] if self.candidate else None

    def create_stopped(self, name, image, prior, marker):
        self.creates += 1
        self.candidate = self.candidate_row()
        self.candidate["Config"]["Labels"] = {module["STAGING_LABEL"]: marker}
        if self.interrupt:
            self.interrupt = False
            raise Interrupted()
        return self.candidate["Id"]


class HandoffIntegration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.signing = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.signing.cleanup)
        cls.key = Path(cls.signing.name) / "key.pem"
        subprocess.run(["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:3072",
                        "-out", str(cls.key)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
        cls.public = subprocess.check_output(["openssl", "pkey", "-in", str(cls.key), "-pubout"])
        cls.key2 = Path(cls.signing.name) / "key2.pem"
        subprocess.run(["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:3072",
                        "-out", str(cls.key2)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
        cls.public2 = subprocess.check_output(["openssl", "pkey", "-in", str(cls.key2), "-pubout"])

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.bundle = self.root / "bundle"
        self.bundle.mkdir(mode=0o700)
        self.trust = self.root / "trust"
        self.trust.mkdir(mode=0o700)
        (self.trust / "signing.pub").write_bytes(self.public)
        (self.trust / "signing.sha256").write_text(hashlib.sha256(self.public).hexdigest() + "\n")
        self.open = self.root / "dispatch.open"
        self.block = self.root / "backend-handoff.blocked"
        self.journal = Journal(self.root / "state")
        self.scope = {"transaction": "a" * 32, "host": "b" * 64, "base_unit_sha256": "c" * 64,
                      "socket_dropin_sha256": "d" * 64}
        self.image_checks = []
        for side, letter, container in (("prior", "e", PRIOR), ("candidate", "f", CANDIDATE)):
            raw = ("fixture OCI receipt " + side).encode()
            (self.bundle / (side + ".json")).write_bytes(raw)
            self.sign(side)
            self.scope[side] = {"commit": letter * 40, "container": container,
                                "receipt_sha256": hashlib.sha256(raw).hexdigest()}
        self.host = FixtureHost(self)
        self.auth_key = self.key
        for manager in (patch.dict(GLOBALS, {"BLOCK": self.block, "OPEN": self.open}),
                        patch.dict(module["backend"], {"approved_image": self.verify_fixture_receipt})):
            manager.start()
            self.addCleanup(manager.stop)

    def sign(self, name, key=None):
        subprocess.run(["openssl", "dgst", "-sha256", "-sign", str(key or self.key), "-out",
                        str(self.bundle / (name + ".sig")), str(self.bundle / (name + ".json"))], check=True)

    def rotate_trust(self):
        """Simulate a completed trust rotation: public2 active, public1 retired."""
        pin1 = hashlib.sha256(self.public).hexdigest()
        pin2 = hashlib.sha256(self.public2).hexdigest()
        (self.trust / "signing.pub").write_bytes(self.public2)
        (self.trust / "signing.sha256").write_text(pin2 + "\n")
        historical = self.trust / "historical"
        historical.mkdir(mode=0o755)
        (historical / (pin1 + ".pub")).write_bytes(self.public)

    def verify_fixture_receipt(self, commit, path, sig, pub, pin, *, container=None, reference_only=False):
        # Real signatures and ordering. OCI verification itself has its own Docker integration suite.
        module["backend"]["release"]["verify_signature"](path.read_bytes(), sig, pub, pin)
        self.image_checks.append((commit, container))
        return "fixture@" + commit

    def grant(self, action="apply", expires=NOW + 900, epoch=19):
        payload = {"format": "cloudpilot-backend-handoff-v1", "action": action,
                   "issued": NOW - 1, "expires": expires, "scope": self.scope,
                   "barrier": {"epoch": epoch, "reference": f"REVIEWED-SEALED-EPOCH-{epoch}"}}
        (self.bundle / "authorization.json").write_text(json.dumps(payload))
        self.sign("authorization", self.auth_key)

    def execute(self, host=None):
        doc = authorize(self.bundle, self.trust, "b" * 64, NOW)
        with self.journal.locked():
            advance(host or self.host, self.journal, doc)

    def test_signed_apply_duplicate_and_separately_authorized_rollback(self):
        self.grant()
        self.execute()
        self.execute()
        self.assertEqual(self.host.trace, [("stop", PRIOR), ("start", CANDIDATE)])
        self.assertEqual(self.image_checks[:2], [("e" * 40, PRIOR), ("f" * 40, CANDIDATE)])
        self.assertFalse(self.block.exists())
        self.grant("rollback", epoch=21)
        self.execute()
        self.assertEqual(self.host.trace[-2:], [("stop", CANDIDATE), ("start", PRIOR)])
        self.assertEqual(self.host.running, {PRIOR})
        self.assertTrue(self.journal.load()["last"]["complete"])
        self.assertEqual(self.journal.load()["last"]["barrier"]["epoch"], 21)
        self.grant()
        with self.assertRaisesRegex(Refusal, "handoff-scope-changed"):
            self.execute()

    def prepare_staging(self):
        self.host = StagingHost(self)
        scope = copy.deepcopy(self.scope)
        del scope["candidate"]["container"]
        scope["rollback"] = "3" * 64
        scope["launch_sha256"] = module["launch_pin"](self.host.prior)
        self.stage_doc = {"format": "cloudpilot-backend-staging-v1", "action": "stage", "issued": NOW - 1,
                          "expires": NOW + 900, "barrier": {"epoch": 19, "reference": "sealed-19"},
                          "scope": scope}
        self.sign_staging()
        manager = patch.dict(GLOBALS, {"probe_http": lambda *args: (404, module["IDLE"])})
        manager.start()
        self.addCleanup(manager.stop)

    def sign_staging(self):
        (self.bundle / "authorization.json").write_text(json.dumps(self.stage_doc))
        self.sign("authorization", self.auth_key)

    def stage(self, identity="b" * 64):
        doc, trust = module["authorize_staging"](self.bundle, self.trust, identity, NOW)
        with self.journal.locked():
            return module["stage"](self.host, self.journal, doc, self.bundle, trust)

    def test_staging_rejects_bad_action_or_receipt_signature_and_unauthorized_host(self):
        self.prepare_staging()
        with self.assertRaisesRegex(Refusal, "wrong-handoff-host"):
            self.stage(identity="a" * 64)
        self.grant()
        with self.assertRaisesRegex(Refusal, "invalid-staging-authorization"):
            self.stage()
        self.sign_staging()
        for filename in ("authorization.sig", "candidate.sig", "prior.sig"):
            with self.subTest(filename=filename):
                file = self.bundle / filename
                original = file.read_bytes()
                file.write_bytes(b"invalid")
                with self.assertRaises(Refusal):
                    self.stage()
                file.write_bytes(original)
        self.assertFalse(self.journal.root.exists())
        self.assertEqual(self.host.creates, 0)

    def test_staging_configuration_drift_refuses_before_creation(self):
        self.prepare_staging()
        self.host.prior["HostConfig"]["Memory"] += 1
        with self.assertRaisesRegex(Refusal, "backend-staging-baseline-drift"):
            self.stage()
        self.assertEqual(self.host.creates, 0)

    def test_staging_verifies_full_id_and_rejects_candidate_credential_drift(self):
        self.prepare_staging()
        self.host.change_candidate = True
        with self.assertRaisesRegex(Refusal, "backend-launch-settings-changed"):
            self.stage()
        self.assertIn(("f" * 40, CANDIDATE), self.image_checks)
        with self.assertRaisesRegex(Refusal, "backend-launch-settings-changed"):
            self.stage()
        self.assertEqual(self.host.creates, 1)

    def test_staging_recovers_after_engine_creates_and_operator_is_interrupted(self):
        self.prepare_staging()
        self.host.interrupt = True
        with self.assertRaises(Interrupted):
            self.stage()
        result = self.stage()
        self.assertEqual(result, self.stage())
        self.assertEqual(result["container"], CANDIDATE)
        self.assertEqual(self.host.running, {PRIOR})
        self.assertEqual(self.host.creates, 1)
        self.assertEqual(self.host.trace, [])
        persisted = b"".join(path.read_bytes() for path in self.journal.root.iterdir())
        self.assertNotIn(b"fixture-secret", persisted + json.dumps(result).encode())
        self.assertNotIn(b"fixture-secret", self.stage_doc["scope"]["launch_sha256"].encode())

    def test_staging_refuses_untracked_name_and_running_duplicate(self):
        self.prepare_staging()
        self.host.candidate = self.host.candidate_row()
        with self.assertRaisesRegex(Refusal, "untracked-backend-candidate"):
            self.stage()
        self.host.candidate = None
        self.host.running.add("4" * 64)
        with self.assertRaisesRegex(Refusal, "another-backend-writer"):
            self.stage()
        self.assertEqual(self.host.creates, 0)

    def test_staging_refuses_replacement_after_success(self):
        self.prepare_staging()
        self.stage()
        self.host.candidate["Id"] = "5" * 64
        with self.assertRaisesRegex(Refusal, "backend-staging-intent-mismatch"):
            self.stage()
        self.assertEqual(self.host.creates, 1)

    def test_staging_does_not_adopt_a_name_without_the_durable_intent_label(self):
        self.prepare_staging()
        self.host.interrupt = True
        with self.assertRaises(Interrupted):
            self.stage()
        self.host.candidate = self.host.candidate_row()
        with self.assertRaisesRegex(Refusal, "backend-staging-container-untracked"):
            self.stage()
        self.assertEqual(self.host.creates, 1)
        self.assertEqual(self.host.running, {PRIOR})

    def test_readiness_failure_stops_target_and_requires_signed_rollback(self):
        self.grant()
        self.host.unhealthy = CANDIDATE
        with self.assertRaisesRegex(Refusal, "backend-readiness-timeout"):
            self.execute()
        self.assertEqual(self.host.running, set())
        self.assertEqual(self.host.trace, [("stop", PRIOR), ("start", CANDIDATE), ("stop", CANDIDATE)])
        self.assertFalse(self.journal.load()["last"]["complete"])
        self.assertTrue(self.block.exists())
        self.grant("rollback")
        self.execute()
        self.assertEqual(self.host.running, {PRIOR})
        self.assertFalse(self.block.exists())

    def test_recovery_after_interruption_with_durable_pin(self):
        self.grant()
        self.host.interrupt_pin = True
        with self.assertRaises(Interrupted):
            self.execute()
        self.assertEqual(self.host.selection, CANDIDATE)
        self.assertTrue(self.block.exists())
        self.assertEqual(self.journal.load()["last"]["target"], CANDIDATE)
        self.execute()
        self.assertEqual(self.host.trace.count(("start", CANDIDATE)), 1)
        self.assertEqual(self.host.running, {CANDIDATE})
        self.assertFalse(self.block.exists())

    def test_failed_supervisor_start_stays_sealed_and_can_resume(self):
        self.grant()
        self.host.fail_start = True
        with self.assertRaisesRegex(OSError, "fixture start failure"):
            self.execute()
        self.assertEqual(self.host.running, set())
        self.assertFalse(self.journal.load()["last"]["complete"])
        self.assertTrue(self.block.exists())
        self.host.fail_start = False
        self.execute()
        self.assertEqual(self.host.running, {CANDIDATE})

    def test_bad_signature_expired_wrong_host_and_mixed_receipt_never_mutate(self):
        self.grant()
        (self.bundle / "authorization.sig").write_bytes(b"wrong")
        with self.assertRaisesRegex(Refusal, "invalid-manifest-signature"):
            self.execute()
        self.grant(expires=NOW)
        with self.assertRaisesRegex(Refusal, "expired-or-invalid"):
            self.execute()
        self.scope["host"] = "c" * 64
        self.grant()
        with self.assertRaisesRegex(Refusal, "wrong-handoff-host"):
            self.execute()
        self.scope["host"] = "b" * 64
        self.grant()
        (self.bundle / "candidate.json").write_bytes(b"wrong receipt")
        with self.assertRaisesRegex(Refusal, "handoff-receipt-digest-mismatch"):
            self.execute()
        self.assertFalse(self.block.exists())
        self.assertFalse(self.journal.path.exists())
        self.assertEqual(self.host.trace, [])

    def test_duplicate_lock_and_foreign_writer_refused(self):
        self.grant()
        with self.journal.locked():
            with self.assertRaises(BlockingIOError):
                self.execute()
        self.host.running = {"9" * 64}
        with self.assertRaisesRegex(Refusal, "backend-baseline-mismatch"):
            self.execute()
        self.host.running = {PRIOR, "9" * 64}
        with self.assertRaisesRegex(Refusal, "another-backend-writer"):
            self.execute()
        self.host.running = {PRIOR}
        self.open.touch()
        with self.assertRaisesRegex(Refusal, "dispatch-open"):
            self.execute()
        self.assertEqual(self.host.trace, [])

    def test_same_backend_launch_policy_required(self):
        before, after = self.host.inspect([PRIOR, CANDIDATE])
        before["HostConfig"]["OomKillDisable"] = False
        after["HostConfig"]["OomKillDisable"] = None
        validate(before, after)
        after["HostConfig"]["OomKillDisable"] = True
        with self.assertRaisesRegex(Refusal, "backend-launch-settings-changed"):
            validate(before, after)
        after["HostConfig"]["OomKillDisable"] = False
        after["Config"]["Env"] = ["BACKEND_ID=different"]
        with self.assertRaisesRegex(Refusal, "backend-launch-settings-changed"):
            validate(before, after)

    def test_pending_restart_requires_unexpired_sealed_exact_target(self):
        self.grant()
        self.host.interrupt_pin = True
        with self.assertRaises(Interrupted):
            self.execute()
        guard = module["check_start"]
        guard(self.host, self.journal, CANDIDATE)
        with self.assertRaisesRegex(Refusal, "backend-pin-unauthorized"):
            guard(self.host, self.journal, PRIOR)
        with patch.object(GLOBALS["time"], "time", return_value=NOW + 901):
            with self.assertRaisesRegex(Refusal, "pending-backend-handoff-expired"):
                guard(self.host, self.journal, CANDIDATE)

    def test_rotated_trust_apply_and_rollback_preserve_boundary(self):
        self.rotate_trust()
        self.auth_key = self.key2
        # The new candidate receipt must be issued under the active signer.
        self.sign("candidate", self.key2)
        self.grant()
        self.execute()
        self.assertEqual(self.host.running, {CANDIDATE})
        # Rollback targets the retained historical backend; its receipt was
        # issued under the retired signer and still verifies via historical/.
        self.grant("rollback", epoch=21)
        self.execute()
        self.assertEqual(self.host.running, {PRIOR})
        self.assertTrue(self.journal.load()["last"]["complete"])

    def test_apply_candidate_receipt_requires_active_signer(self):
        self.rotate_trust()
        self.auth_key = self.key2
        # candidate.sig is still signed by the retired key from setUp.
        self.grant()
        with self.assertRaisesRegex(Refusal, "untrusted-handoff-receipt-signer"):
            self.execute()
        self.assertEqual(self.host.trace, [])

    def test_retired_signer_cannot_authorize_after_rotation(self):
        self.rotate_trust()
        self.auth_key = self.key  # retired signer attempts a new authorization
        self.sign("candidate", self.key2)
        self.grant()
        with self.assertRaises(Refusal):
            self.execute()
        self.assertEqual(self.host.trace, [])
        self.assertFalse(self.journal.path.exists())

    def test_staging_accepts_historical_prior_but_requires_active_candidate(self):
        self.prepare_staging()
        self.rotate_trust()
        self.auth_key = self.key2
        self.sign_staging()
        # prior.json is signed by the retired key (accepted via historical/);
        # candidate.sig is also retired-key -> refused for new work.
        with self.assertRaisesRegex(Refusal, "untrusted-handoff-receipt-signer"):
            self.stage()
        self.assertEqual(self.host.creates, 0)
        self.sign("candidate", self.key2)
        result = self.stage()
        self.assertEqual(result["container"], CANDIDATE)
        self.assertEqual(self.host.creates, 1)

    def test_missing_historical_key_breaks_prior_receipt_verification(self):
        self.rotate_trust()
        (self.trust / "historical" / (hashlib.sha256(self.public).hexdigest() + ".pub")).unlink()
        self.auth_key = self.key2
        self.sign("candidate", self.key2)
        self.grant()
        with self.assertRaisesRegex(Refusal, "untrusted-handoff-receipt-signer"):
            self.execute()
        self.assertEqual(self.host.trace, [])

    def write_rotation_journal(self, complete):
        state = self.root / "rotation-state.json"
        state.write_text(json.dumps({"used": [], "last": {"complete": complete}}))
        return state

    def test_pending_rotation_fences_authorize_stage_execute_and_start(self):
        # An interrupted rotation before the live-key swap leaves the old
        # pair valid on disk; the durable journal must fence every
        # authorization path until reconciliation completes.
        self.grant()
        state = self.write_rotation_journal(complete=False)
        with patch.dict(GLOBALS, {"ROTATION_STATE": state}):
            with self.assertRaisesRegex(Refusal, "trust-rotation-in-progress"):
                self.execute()
            self.assertEqual(self.host.trace, [])
            self.assertFalse(self.journal.path.exists())
            guard = module["check_start"]
            with self.assertRaisesRegex(Refusal, "trust-rotation-in-progress"):
                guard(self.host, self.journal, CANDIDATE)
            self.prepare_staging()
            with self.assertRaisesRegex(Refusal, "trust-rotation-in-progress"):
                self.stage()
            self.assertEqual(self.host.creates, 0)

    def test_pending_rotation_blocks_preverified_authorization(self):
        # Authorization verified before the rotation journal appeared must
        # not execute under retired authority afterward.
        self.grant()
        doc = authorize(self.bundle, self.trust, "b" * 64, NOW)
        state = self.write_rotation_journal(complete=False)
        with patch.dict(GLOBALS, {"ROTATION_STATE": state}):
            with self.journal.locked():
                with self.assertRaisesRegex(Refusal, "trust-rotation-in-progress"):
                    advance(self.host, self.journal, doc)
        self.assertEqual(self.host.trace, [])
        self.assertFalse(self.block.exists())

    def test_rotation_fence_lifts_only_after_reconciliation(self):
        self.grant()
        state = self.write_rotation_journal(complete=False)
        manager = patch.dict(GLOBALS, {"ROTATION_STATE": state})
        manager.start()
        self.addCleanup(manager.stop)
        with self.assertRaisesRegex(Refusal, "trust-rotation-in-progress"):
            self.execute()
        # resume() reconciles and marks the journal complete; only then can
        # the same signed authorization proceed.
        state.write_text(json.dumps({"used": ["x"], "last": {"complete": True}}))
        self.execute()
        self.assertEqual(self.host.running, {CANDIDATE})

    def test_completed_rotation_journal_does_not_fence(self):
        self.grant()
        state = self.write_rotation_journal(complete=True)
        with patch.dict(GLOBALS, {"ROTATION_STATE": state}):
            self.execute()
        self.assertEqual(self.host.running, {CANDIDATE})

    def test_readiness_waits_for_simple_service_to_start_container(self):
        host = module["Host"]()
        state = {"Running": True, "Paused": False, "Restarting": False, "StartedAt": "fixture-start"}
        running = {"State": state, "RestartCount": 0,
                   "Config": {"Env": ["BACKEND_ID=fixture", "BUILD_TOKEN=" + "b" * 48,
                                      "RUNTIME_TOKEN=" + "r" * 48]}}
        stopped = dict(running, State=dict(state, Running=False))
        body = json.dumps({"status": "ok", "backendId": "fixture",
                           "capabilities": dict.fromkeys(("strongIsolation", "resourceLimits", "networkIsolation"), True)}).encode()
        with (patch.object(host, "inspect", side_effect=[[stopped], [running], [running]]) as inspect,
              patch.object(host, "writers"), patch.object(host, "sealed"),
              patch.dict(GLOBALS, {"probe_http": lambda *args: (200, body)}),
              patch.object(GLOBALS["time"], "sleep")):
            host.ready(CANDIDATE, self.scope["transaction"])
        self.assertEqual(inspect.call_count, 3)


@unittest.skipUnless(shutil.which("nginx"), "disposable Nginx is required for the proxy test")
class ProxyIntegration(unittest.TestCase):
    def test_handoff_block_overrides_open_dispatch(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            with socket.socket() as probe:
                probe.bind(("127.0.0.1", 0))
                port = probe.getsockname()[1]
            config = (HERE / "submission-backend.nginx.conf").read_text()
            config = config.replace("@PRIVATE_ADDRESS@", "127.0.0.1").replace("@DISPATCH_PORT@", str(port))
            config = config.replace("@UPSTREAM_PORT@", "1").replace("/var/lib/cloudpilot-submission", temp)
            (root / "nginx.conf").write_text("daemon off;\npid " + temp +
                "/nginx.pid;\nerror_log stderr;\nevents {}\nhttp { access_log off;\n" + config + "\n}\n")
            process = subprocess.Popen(["nginx", "-p", temp, "-c", str(root / "nginx.conf")],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            self.addCleanup(process.stderr.close)
            def probe(method, path):
                connection = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
                try:
                    connection.request(method, path)
                    response = connection.getresponse()
                    return response.status, response.read()
                finally:
                    connection.close()
            try:
                for _ in range(50):
                    with contextlib.suppress(OSError):
                        self.assertEqual(probe("GET", "/_cloudpilot/backend-handoff"),
                                         (404, module["IDLE"]))
                        break
                    time.sleep(.05)
                else:
                    self.fail("disposable Nginx did not become ready")
                self.assertEqual(probe("POST", "/v1/builds"), (503, module["SEAL"]))
                (root / "dispatch.open").touch()
                self.assertEqual(probe("POST", "/v1/builds")[0], 502)
                (root / "backend-handoff.blocked").touch()
                self.assertEqual(probe("GET", "/_cloudpilot/backend-handoff"), (503, module["BLOCKED"]))
                for method, path in (("POST", "/v1/builds"), ("PUT", "/v1/networks/fixture"),
                                     ("DELETE", "/v1/images/fixture")):
                    self.assertEqual(probe(method, path), (503, module["SEAL"]))
            finally:
                process.terminate()
                process.wait(timeout=5)


if __name__ == "__main__":
    unittest.main()
