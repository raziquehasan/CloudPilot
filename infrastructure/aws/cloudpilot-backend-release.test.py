"""Exercise OCI manifest and signed backend receipt verification."""
import hashlib
import io
import json
from pathlib import Path
import runpy
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import Mock, patch

script = Path(__file__).with_name("cloudpilot-backend-release.py")
backend = runpy.run_path(str(script))
functions = backend["review"].__globals__
COMMIT = "1" * 40
LAYER = "sha256:" + "2" * 64
CONFIG = "sha256:" + "3" * 64


def digest(raw):
    return "sha256:" + hashlib.sha256(raw).hexdigest()


class BackendReleaseTests(unittest.TestCase):
    def review_fixture(self, *, correct_layers=True, provenance=True):
        documents = {}

        def document(repository, **fields):
            raw = json.dumps({"schemaVersion": 2, **fields}).encode()
            value = digest(raw)
            documents[f"{repository}@{value}"] = raw
            return value

        def amd64(value):
            return {"digest": value, "platform": {"os": "linux", "architecture": "amd64"}}

        upstream = document(backend["BASE"], layers=[{"digest": LAYER}])
        base_index = document(backend["BASE"], manifests=[amd64(upstream)])
        platform = document(backend["IMAGE"], config={"digest": CONFIG}, layers=[
            {"digest": LAYER if correct_layers else CONFIG}, {"digest": CONFIG},
        ])
        attestation = document(backend["IMAGE"], layers=[{
            "annotations": {"in-toto.io/predicate-type": "https://slsa.dev/provenance/v1"},
        }])
        index = document(backend["IMAGE"], manifests=[amd64(platform), {
            "digest": attestation, "annotations": {
                "vnd.docker.reference.type": "attestation-manifest",
                "vnd.docker.reference.digest": platform if provenance else upstream,
            },
        }])
        subject = f'{backend["IMAGE"]}@{index}'
        return subject, documents, base_index, upstream, platform

    def test_review_binds_the_source_workflow_base_layers_and_immutable_config(self):
        image, documents, base_index, upstream, platform = self.review_fixture()
        with (patch.dict(functions, BASE_INDEX=base_index, BASE_MANIFEST=upstream),
              patch.dict(functions, run=lambda *args: documents[args[-1]] if args[0] == "docker" else b"")):
            result = backend["review"](COMMIT, image)
            backend["validate_receipt"](result, COMMIT)
        self.assertEqual(result["platform_manifest"], platform)
        self.assertEqual(result["image_id"], CONFIG)
        self.assertEqual(result["image"], image)

    def test_refuses_unsigned_or_wrong_workflow_and_mutable_refs(self):
        image, _, _, _, _ = self.review_fixture()
        command = subprocess.CalledProcessError(1, "fixture")
        run = Mock(side_effect=command)
        with patch.dict(functions, run=run):
            with self.assertRaises(subprocess.CalledProcessError):
                backend["review"](COMMIT, image)
            run.assert_called_once_with(
                "gh", "attestation", "verify", f"oci://{image}", "--repo", backend["REPO"],
                "--signer-workflow", backend["WORKFLOW"], "--source-ref", "refs/heads/main",
                "--source-digest", COMMIT, "--signer-digest", COMMIT, "--deny-self-hosted-runners",
                "--predicate-type", "https://slsa.dev/provenance/v1",
            )
            with self.assertRaisesRegex(backend["Refusal"], "invalid-backend-release-target"):
                backend["review"](COMMIT, backend["IMAGE"] + ":latest")

    def test_refuses_mutated_index_wrong_base_or_detached_provenance(self):
        for fault, message in (
            ("index", "backend-registry-digest-mismatch"),
            ("layers", "backend-base-layer-mismatch"),
            ("attestation", "missing-backend-buildkit-provenance"),
        ):
            image, documents, base_index, upstream, _ = self.review_fixture(
                correct_layers=fault != "layers", provenance=fault != "attestation")
            if fault == "index":
                documents[image] += b" "
            with (self.subTest(fault=fault), patch.dict(functions, BASE_INDEX=base_index, BASE_MANIFEST=upstream),
                  patch.dict(functions, run=lambda *args: documents[args[-1]] if args[0] == "docker" else b"")):
                with self.assertRaisesRegex(backend["Refusal"], message):
                    backend["review"](COMMIT, image)

    def test_containerd_archive_refuses_missing_tampered_or_ambiguous_content(self):
        layer = b"fixture layer"
        config = json.dumps({"fixture": "config"}).encode()
        manifest = json.dumps({"schemaVersion": 2, "config": {"digest": digest(config)},
                               "layers": [{"digest": digest(layer)}]}).encode()
        index = json.dumps({"schemaVersion": 2, "manifests": [
            {"digest": digest(manifest), "platform": {"os": "linux", "architecture": "amd64"}},
        ]}).encode()
        index_path, manifest_path, config_path, layer_path = (
            backend["blob_name"](digest(raw)) for raw in (index, manifest, config, layer))
        receipt = {"image": f'{backend["IMAGE"]}@{digest(index)}', "image_id": digest(config),
                   "platform_manifest": digest(manifest)}
        entries = [("index.json", json.dumps({"manifests": [{"digest": digest(index)}]}).encode()),
                   (index_path, index), (manifest_path, manifest), (config_path, config), (layer_path, layer)]

        def verify(members):
            archive = io.BytesIO()
            with tarfile.open(fileobj=archive, mode="w") as target:
                for name, raw in members:
                    info = tarfile.TarInfo(name)
                    info.size = len(raw)
                    target.addfile(info, io.BytesIO(raw))
            archive.seek(0)
            with tarfile.open(fileobj=archive, mode="r:") as source:
                return backend["check_local_archive"](source, receipt, True)

        self.assertEqual(verify(entries), {"fixture": "config"})
        for path in (index_path, manifest_path, config_path, layer_path):
            with self.subTest(path=path), self.assertRaisesRegex(backend["Refusal"], "digest-mismatch"):
                verify([(name, raw + b"x" if name == path else raw) for name, raw in entries])
        with self.assertRaisesRegex(backend["Refusal"], "missing-backend-local-content"):
            verify(entries[:-1])
        with self.assertRaisesRegex(backend["Refusal"], "ambiguous-backend-local-content"):
            verify(entries + entries[-1:])

    @unittest.skipUnless(Path("/usr/bin/openssl").is_file(), "requires Linux OpenSSL")
    def test_release_signature_and_local_image_identity(self):
        image, _, _, _, platform = self.review_fixture()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            private, public, signature, receipt = (root / name for name in ("private", "public", "signature", "receipt"))
            subprocess.run(["openssl", "genpkey", "-algorithm", "RSA", "-out", private],
                           check=True, capture_output=True)
            subprocess.run(["openssl", "pkey", "-in", private, "-pubout", "-out", public],
                           check=True, capture_output=True)
            value = dict(format=1, commit=COMMIT, image=image, platform_manifest=platform, image_id=CONFIG,
                         base_index=backend["BASE_INDEX"], base_manifest=backend["BASE_MANIFEST"])
            receipt.write_text(json.dumps(value))
            subprocess.run(["openssl", "dgst", "-sha256", "-sign", private, "-out", signature, receipt], check=True)
            key_digest = hashlib.sha256(public.read_bytes()).hexdigest()
            args = receipt, signature, public, key_digest
            self.assertEqual(backend["approved_image"](COMMIT, *args, reference_only=True), image)
            with self.assertRaisesRegex(backend["Refusal"], "invalid-backend-release-receipt"):
                backend["approved_image"]("0" * 40, *args, reference_only=True)
            with self.assertRaisesRegex(backend["Refusal"], "untrusted-signing-key"):
                backend["approved_image"](COMMIT, receipt, signature, public, "0" * 64, reference_only=True)
            labels = {"org.opencontainers.image.source": f'https://github.com/{backend["REPO"]}',
                      "org.opencontainers.image.revision": COMMIT}
            local = {"Id": CONFIG, "Os": "linux", "Architecture": "amd64", "RepoDigests": [image],
                     "RootFS": {"Layers": [LAYER]}}
            config = {"os": "linux", "architecture": "amd64", "config": {"Labels": labels},
                      "rootfs": {"diff_ids": [LAYER]}}
            with patch.dict(functions, uses_containerd=lambda: False, local_inspect=lambda *_a, **_k: local,
                            local_config=lambda *_: config):
                self.assertEqual(backend["approved_image"](COMMIT, *args), image)
                local["Id"] = LAYER
                with self.assertRaisesRegex(backend["Refusal"], "backend-local-image-mismatch"):
                    backend["approved_image"](COMMIT, *args)
            receipt.write_text(json.dumps(dict(value, image_id=LAYER)))
            with self.assertRaisesRegex(backend["Refusal"], "invalid-manifest-signature"):
                backend["approved_image"](COMMIT, *args, reference_only=True)


if __name__ == "__main__":
    unittest.main()
