#!/usr/bin/env python3
"""Disposable trust-rotation journal, package and fail-closed swap tests."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
module = runpy.run_path(str(HERE / "cloudpilot-trust-rotation.py"))
activate, resume, context, Journal, Refusal = (
    module[name] for name in ("activate", "resume", "context", "Journal", "Refusal")
)
GLOBALS = activate.__globals__
HOST = "a" * 64
NOW = int(time.time())


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def rsa_key(directory, name="key.pem", bits=3072):
    key = Path(directory) / name
    subprocess.run(["openssl", "genpkey", "-algorithm", "RSA",
                    f"-pkeyopt", f"rsa_keygen_bits:{bits}", "-out", str(key)],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    public = subprocess.check_output(["openssl", "pkey", "-in", str(key), "-pubout"])
    return key, public


def sign(key, raw):
    with tempfile.TemporaryDirectory() as temp:
        message = Path(temp) / "message"
        detached = Path(temp) / "signature"
        message.write_bytes(raw)
        subprocess.run(["openssl", "dgst", "-sha256", "-sign", str(key),
                        "-out", str(detached), str(message)], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return detached.read_bytes()


@unittest.skipUnless(getattr(os, "geteuid", lambda: -1)() == 0,
                     "requires disposable Linux root")
class TrustRotationTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.trust = self.root / "trust"
        self.trust.mkdir(mode=0o755)
        self.state = self.root / "state"
        self.journal = Journal(self.state)
        self.package = self.root / "package"
        self.package.mkdir(mode=0o700)
        self.submission = self.root / "submission"
        self.handoff_state = self.root / "handoff-state.json"
        self.handoff_dir = self.root / "handoff"
        self.state.mkdir(mode=0o700)
        # Old signer is the live trust; new signer signs its own enrollment.
        self.old_key, self.old_public = rsa_key(self.root, "old.pem")
        self.new_key, self.new_public = rsa_key(self.root, "new.pem")
        self.write_trust(self.old_public)
        self.record = {
            "format": "cloudpilot-backend-trust-rotation-v1",
            "host": HOST,
            "current_signer_sha256": sha(self.old_public),
            "new_signer_sha256": sha(self.new_public),
            "transaction": "b" * 32,
            "issued": NOW - 10,
            "expires": NOW + 600,
            "reference": "OWNER-APPROVAL-1",
        }
        for manager in (
            patch.dict(GLOBALS, {"SUBMISSION": self.submission,
                                 "HANDOFF_STATE": self.handoff_state,
                                 "HANDOFF_DIR": self.handoff_dir,
                                 "HANDOFF_LOCK": self.handoff_dir / "lock",
                                 "HANDOFF_BLOCK": self.submission / "backend-handoff.blocked",
                                 "machine_host": lambda: HOST}),
        ):
            manager.start()
            self.addCleanup(manager.stop)
        self.write_package()

    def write_trust(self, public):
        (self.trust / "signing.pub").write_bytes(public)
        (self.trust / "signing.sha256").write_text(sha(public) + "\n")
        for leftover in ("signing.pub.next", "signing.sha256.next",
                         "signing.pub.retiring", "signing.sha256.retiring"):
            (self.trust / leftover).unlink(missing_ok=True)
        historical = self.trust / "historical"
        if historical.exists():
            for entry in historical.iterdir():
                entry.unlink()
            historical.rmdir()

    def write_package(self, mutate=None):
        for entry in self.package.iterdir():
            entry.unlink()
        record = dict(self.record)
        if mutate:
            mutate(record)
        raw = json.dumps(record, sort_keys=True).encode()
        (self.package / "authorization.json").write_bytes(raw)
        (self.package / "authorization.sig").write_bytes(sign(self.new_key, raw))
        (self.package / "signing.pub").write_bytes(self.new_public)
        for path in self.package.iterdir():
            os.chmod(path, 0o600)
        self.approval = sha(raw)
        return raw

    def test_valid_enrollment_swaps_pair_and_retires_old(self):
        approved, new_pin = activate(self.journal, self.trust, self.package, self.approval, NOW)
        self.assertEqual(approved, self.approval)
        self.assertEqual(new_pin, sha(self.new_public))
        self.assertEqual((self.trust / "signing.pub").read_bytes(), self.new_public)
        self.assertEqual((self.trust / "signing.sha256").read_text().strip(), new_pin)
        old = self.trust / "historical" / (sha(self.old_public) + ".pub")
        self.assertEqual(old.read_bytes(), self.old_public)
        ledger = self.journal.load()
        self.assertTrue(ledger["last"]["complete"])
        self.assertEqual(ledger["used"], [self.approval])
        for leftover in ("signing.pub.next", "signing.sha256.next",
                         "signing.pub.retiring", "signing.sha256.retiring"):
            self.assertFalse((self.trust / leftover).exists())

    def test_wrong_approval_digest_rejected(self):
        with self.assertRaisesRegex(Refusal, "rotation-approval-digest-mismatch"):
            activate(self.journal, self.trust, self.package, "0" * 64, NOW)

    def test_forged_package_rejected_by_digest(self):
        self.write_package(mutate=lambda r: r.update(reference="FORGED"))
        # approval was computed over the forged record, so pass a stale digest
        with self.assertRaisesRegex(Refusal, "rotation-approval-digest-mismatch"):
            activate(self.journal, self.trust, self.package, "f" * 64, NOW)

    def test_invalid_possession_signature_rejected(self):
        raw = (self.package / "authorization.json").read_bytes()
        (self.package / "authorization.sig").write_bytes(sign(self.old_key, raw))
        with self.assertRaises(Refusal):
            activate(self.journal, self.trust, self.package, self.approval, NOW)

    def test_wrong_host_binding_rejected(self):
        self.write_package(mutate=lambda r: r.update(host="c" * 64))
        with self.assertRaisesRegex(Refusal, "invalid-rotation-authorization"):
            activate(self.journal, self.trust, self.package, self.approval, NOW)

    def test_expired_authorization_rejected(self):
        self.write_package(mutate=lambda r: r.update(issued=NOW - 7200, expires=NOW - 3600))
        with self.assertRaisesRegex(Refusal, "invalid-rotation-authorization"):
            activate(self.journal, self.trust, self.package, self.approval, NOW)

    def test_replay_rejected(self):
        activate(self.journal, self.trust, self.package, self.approval, NOW)
        # Restore old trust to attempt replay.
        self.write_trust(self.old_public)
        with self.assertRaisesRegex(Refusal, "rotation-authorization-replayed"):
            activate(self.journal, self.trust, self.package, self.approval, NOW)

    def test_concurrent_activation_rejected(self):
        with self.journal.locked():
            with self.assertRaises(OSError):
                with self.journal.locked():
                    pass

    def test_dispatch_open_rejected(self):
        self.submission.mkdir(mode=0o700)
        (self.submission / "dispatch.open").write_text("open")
        with self.assertRaisesRegex(Refusal, "dispatch-open"):
            activate(self.journal, self.trust, self.package, self.approval, NOW)

    def test_pending_handoff_rejected(self):
        self.handoff_state.write_text(json.dumps({"last": {"complete": False}}))
        with self.assertRaisesRegex(Refusal, "backend-handoff-pending"):
            activate(self.journal, self.trust, self.package, self.approval, NOW)

    def test_interruption_before_swap_resumes(self):
        def boom(trust, key, pin):
            raise RuntimeError("simulated crash")

        with patch.dict(GLOBALS, {"stage_swap": boom}):
            with self.assertRaises(RuntimeError):
                activate(self.journal, self.trust, self.package, self.approval, NOW)
        # Retired key already preserved; live pair still old.
        self.assertEqual((self.trust / "signing.pub").read_bytes(), self.old_public)
        self.assertTrue((self.trust / "historical" /
                         (sha(self.old_public) + ".pub")).exists())
        self.assertFalse(self.journal.load()["last"]["complete"])
        resume(self.journal, self.trust)
        self.assertEqual((self.trust / "signing.pub").read_bytes(), self.new_public)
        self.assertTrue(self.journal.load()["last"]["complete"])

    def test_interruption_during_swap_resumes(self):
        def partial(trust):
            os.rename(trust / "signing.pub", trust / "signing.pub.retiring")
            raise RuntimeError("simulated crash mid-swap")

        with patch.dict(GLOBALS, {"swap": partial}):
            with self.assertRaises(RuntimeError):
                activate(self.journal, self.trust, self.package, self.approval, NOW)
        # Pair inconsistent: signing.pub missing -> fail closed, reported as
        # no active signer rather than a crash.
        self.assertFalse((self.trust / "signing.pub").exists())
        self.assertIsNone(context(self.trust)["active_signer_sha256"])
        resume(self.journal, self.trust)
        self.assertEqual((self.trust / "signing.pub").read_bytes(), self.new_public)
        self.assertEqual((self.trust / "signing.sha256").read_text().strip(), sha(self.new_public))
        self.assertTrue((self.trust / "historical" /
                         (sha(self.old_public) + ".pub")).exists())
        self.assertTrue(self.journal.load()["last"]["complete"])

    def test_interruption_after_swap_before_finish_resumes(self):
        with patch.dict(GLOBALS, {"finish": lambda j, t: (_ for _ in ()).throw(RuntimeError("crash"))}):
            with self.assertRaises(RuntimeError):
                activate(self.journal, self.trust, self.package, self.approval, NOW)
        resume(self.journal, self.trust)
        self.assertTrue(self.journal.load()["last"]["complete"])
        self.assertEqual(self.journal.load()["used"], [self.approval])

    def test_resume_without_pending_refuses(self):
        with self.assertRaisesRegex(Refusal, "no-pending-rotation"):
            resume(self.journal, self.trust)

    def test_rsa2048_replacement_rejected(self):
        small_key, small_public = rsa_key(self.root, "small.pem", bits=2048)
        record = dict(self.record)
        record["new_signer_sha256"] = sha(small_public)
        raw = json.dumps(record, sort_keys=True).encode()
        for entry in self.package.iterdir():
            entry.unlink()
        (self.package / "authorization.json").write_bytes(raw)
        (self.package / "authorization.sig").write_bytes(sign(small_key, raw))
        (self.package / "signing.pub").write_bytes(small_public)
        for path in self.package.iterdir():
            os.chmod(path, 0o600)
        with self.assertRaisesRegex(Refusal, "rotation-requires-rsa-3072"):
            activate(self.journal, self.trust, self.package, sha(raw), NOW)

    def test_same_signer_rejected(self):
        # A self-consistent package that "replaces" the signer with itself,
        # validly signed by the old key, must still be refused.
        record = dict(self.record)
        record["new_signer_sha256"] = sha(self.old_public)
        raw = json.dumps(record, sort_keys=True).encode()
        for entry in self.package.iterdir():
            entry.unlink()
        (self.package / "authorization.json").write_bytes(raw)
        (self.package / "authorization.sig").write_bytes(sign(self.old_key, raw))
        (self.package / "signing.pub").write_bytes(self.old_public)
        for path in self.package.iterdir():
            os.chmod(path, 0o600)
        with self.assertRaisesRegex(Refusal, "rotation-signer-must-change"):
            activate(self.journal, self.trust, self.package, sha(raw), NOW)

    def test_tampered_active_signer_detected(self):
        activate(self.journal, self.trust, self.package, self.approval, NOW)
        # Tamper: replace active pub with unrelated key material.
        _, foreign = rsa_key(self.root, "foreign.pem")
        (self.trust / "signing.pub").write_bytes(foreign)
        self.assertIsNone(context(self.trust)["active_signer_sha256"])

    def test_extra_package_file_rejected(self):
        (self.package / "release-private.pem").write_bytes(b"must never ship")
        os.chmod(self.package / "release-private.pem", 0o600)
        with self.assertRaises(Refusal):
            activate(self.journal, self.trust, self.package, self.approval, NOW)

    def hold_handoff_lock(self):
        """Simulate a backend handoff operator holding the shared lock."""
        self.handoff_dir.mkdir(mode=0o700, exist_ok=True)
        fd = os.open(self.handoff_dir / "lock",
                     os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        handle = os.fdopen(fd, "rb")
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.addCleanup(handle.close)
        return handle

    def test_handoff_lock_contention_refuses_rotation(self):
        self.hold_handoff_lock()
        with self.assertRaisesRegex(Refusal, "backend-handoff-in-progress"):
            activate(self.journal, self.trust, self.package, self.approval, NOW)
        # Trust untouched and no journal transaction recorded.
        self.assertEqual((self.trust / "signing.pub").read_bytes(), self.old_public)
        self.assertIsNone(self.journal.load()["last"])

    def test_rotation_holds_handoff_lock_through_activation(self):
        real_finish = GLOBALS["finish"]

        def guarded_finish(journal_, trust_):
            # While the rotation holds the shared lock, a handoff operator
            # must be unable to take it (non-blocking, immediate refusal).
            fd = os.open(self.handoff_dir / "lock", os.O_RDWR | os.O_NOFOLLOW)
            with os.fdopen(fd, "rb") as probe:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
            real_finish(journal_, trust_)

        with patch.dict(GLOBALS, {"finish": guarded_finish}):
            activate(self.journal, self.trust, self.package, self.approval, NOW)
        self.assertEqual((self.trust / "signing.pub").read_bytes(), self.new_public)

    def test_resume_refuses_while_handoff_lock_held(self):
        def boom(trust, key, pin):
            raise RuntimeError("simulated crash")

        with patch.dict(GLOBALS, {"stage_swap": boom}):
            with self.assertRaises(RuntimeError):
                activate(self.journal, self.trust, self.package, self.approval, NOW)
        self.assertFalse(self.journal.load()["last"]["complete"])
        self.hold_handoff_lock()
        with self.assertRaisesRegex(Refusal, "backend-handoff-in-progress"):
            resume(self.journal, self.trust)
        # Still pending: resume remains fail-closed, never half-applied.
        self.assertFalse(self.journal.load()["last"]["complete"])

    def test_post_rotation_modes_match_enrollment(self):
        activate(self.journal, self.trust, self.package, self.approval, NOW)
        # Prepare-ProductionBackend.ps1 asserts pin == 0:600, pub == 0:644.
        self.assertEqual((self.trust / "signing.sha256").stat().st_mode & 0o777, 0o600)
        self.assertEqual((self.trust / "signing.pub").stat().st_mode & 0o777, 0o644)
        self.assertEqual((self.trust / "historical" /
                          (sha(self.old_public) + ".pub")).stat().st_mode & 0o777, 0o644)

    def test_context_reports_active_and_historical(self):
        activate(self.journal, self.trust, self.package, self.approval, NOW)
        report = context(self.trust)
        self.assertEqual(report["active_signer_sha256"], sha(self.new_public))
        self.assertEqual(report["historical_signer_sha256"], [sha(self.old_public)])
        self.assertEqual(report["host"], HOST)


if __name__ == "__main__":
    unittest.main()
