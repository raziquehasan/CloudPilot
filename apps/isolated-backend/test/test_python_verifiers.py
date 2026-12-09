"""Behavioral tests for the verified Python artifact verifiers.

Runs the REAL scripts (verify-image-archive.py,
verified-artifact-stream.py, sealed-artifact.py) against
generated OCI-layout docker-archive fixtures — valid and
adversarial. Requires Linux (fcntl/memfd); the TypeScript
wrapper test skips when fcntl is unavailable.

Fixture format matches what BuildKit `type=docker` emits
and what the verifier requires:

  <tar>
    blobs/sha256/<manifest-hex>   OCI image manifest
    blobs/sha256/<config-hex>     image config JSON
    blobs/sha256/<layer-hex>      gzipped layer tar
    index.json                    OCI index (1 manifest)
    manifest.json                 docker load manifest
    oci-layout                    {"imageLayoutVersion":"1.0.0"}
"""

import gzip
import hashlib
import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

SRC = Path(__file__).resolve().parent.parent / "src"
VERIFY = SRC / "verify-image-archive.py"
STREAM = SRC / "verified-artifact-stream.py"

TAG = "testimage:1"
IMAGE_NAME = "docker.io/library/" + TAG

# Actual worker-generated format (image-artifact.ts):
# cloudpilot/project-<uuid>:<commit40>-<uuid>-<attempt>
WORKER_TAG = (
    "cloudpilot/project-11111111-2222-4333-8444-555555555555:"
    + "f" * 40
    + "-66666666-7777-4888-8999-000000000000-3"
)
WORKER_IMAGE_NAME = "docker.io/" + WORKER_TAG

LAYER_TAR = (
    b"test layer payload\n" * 64
)


def sha256(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def blob_name(digest):
    return "blobs/sha256/" + digest.split(":", 1)[1]


def build_fixture(tag=TAG, image_name=None):
    """Return (archive_bytes, metadata_dict)."""
    image_name = image_name or ("docker.io/library/" + tag)

    diff_id = sha256(LAYER_TAR)
    layer_blob = gzip.compress(LAYER_TAR)
    layer_digest = sha256(layer_blob)

    config = {
        "architecture": "amd64",
        "os": "linux",
        "config": {},
        "rootfs": {"type": "layers", "diff_ids": [diff_id]},
        "history": [{}],
    }
    config_bytes = json.dumps(config, separators=(",", ":")).encode()
    config_digest = sha256(config_bytes)

    manifest = {
        "schemaVersion": 2,
        "mediaType": "application/vnd.oci.image.manifest.v1+json",
        "config": {
            "mediaType": "application/vnd.oci.image.config.v1+json",
            "digest": config_digest,
            "size": len(config_bytes),
        },
        "layers": [
            {
                "mediaType": "application/vnd.oci.image.layer.v1.tar+gzip",
                "digest": layer_digest,
                "size": len(layer_blob),
            }
        ],
    }
    manifest_bytes = json.dumps(manifest, separators=(",", ":")).encode()
    manifest_digest = sha256(manifest_bytes)

    index = {
        "schemaVersion": 2,
        "manifests": [
            {
                "mediaType": "application/vnd.oci.image.manifest.v1+json",
                "digest": manifest_digest,
                "size": len(manifest_bytes),
                "platform": {"os": "linux", "architecture": "amd64"},
                "annotations": {
                    "io.containerd.image.name": image_name
                },
            }
        ],
    }
    docker_manifest = [
        {
            "Config": blob_name(config_digest),
            "RepoTags": [tag],
            "Layers": [blob_name(layer_digest)],
        }
    ]

    files = {
        "index.json": json.dumps(index, separators=(",", ":")).encode(),
        "manifest.json": json.dumps(
            docker_manifest, separators=(",", ":")
        ).encode(),
        "oci-layout": json.dumps(
            {"imageLayoutVersion": "1.0.0"}
        ).encode(),
        blob_name(manifest_digest): manifest_bytes,
        blob_name(config_digest): config_bytes,
        blob_name(layer_digest): layer_blob,
    }

    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w", format=tarfile.USTAR_FORMAT) as tar:
        for directory in ("blobs", "blobs/sha256"):
            info = tarfile.TarInfo(directory)
            info.type = tarfile.DIRTYPE
            info.mode = 0o755
            tar.addfile(info)
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = 0o644
            tar.addfile(info, io.BytesIO(data))

    metadata = {
        "containerimage.config.digest": config_digest,
        "containerimage.digest": manifest_digest,
        "containerimage.descriptor": {
            "digest": manifest_digest,
            "mediaType": "application/vnd.oci.image.manifest.v1+json",
            "size": len(manifest_bytes),
            "platform": {"os": "linux", "architecture": "amd64"},
        },
        "image.name": image_name,
    }
    return buffer.getvalue(), metadata


def write_fixture(directory, archive, metadata):
    archive_path = Path(directory) / "image.tar"
    metadata_path = Path(directory) / "metadata.json"
    archive_path.write_bytes(archive)
    metadata_path.write_text(json.dumps(metadata))
    return archive_path, metadata_path


def run_verify(directory, archive, metadata, tag=TAG, extra_args=None):
    archive_path, metadata_path = write_fixture(directory, archive, metadata)
    cmd = [
        sys.executable,
        "-I",
        "-B",
        str(VERIFY),
    ]
    if extra_args:
        cmd += extra_args
    else:
        cmd += [str(archive_path), str(metadata_path), tag]
    return subprocess.run(
        cmd, capture_output=True, timeout=120
    )


def repack(files):
    """files: {name: bytes} -> tar bytes."""
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w", format=tarfile.USTAR_FORMAT) as tar:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = 0o644
            tar.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


def archive_files(archive):
    """Extract tar -> {name: bytes} for regular files."""
    out = {}
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:") as tar:
        for member in tar:
            if member.isfile():
                out[member.name] = tar.extractfile(member).read()
    return out


def layer_blob_name(files, metadata):
    """The blobs/sha256 entry that is neither manifest nor config."""
    bound = {
        blob_name(metadata["containerimage.digest"]),
        blob_name(metadata["containerimage.config.digest"]),
    }
    return next(
        name
        for name in files
        if name.startswith("blobs/sha256/") and name not in bound
    )


class VerifyImageArchiveTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name
        self.archive, self.metadata = build_fixture()

    def tearDown(self):
        self.tmp.cleanup()

    def verify(self, archive=None, metadata=None, tag=TAG):
        return run_verify(
            self.dir,
            self.archive if archive is None else archive,
            self.metadata if metadata is None else metadata,
            tag,
        )

    def test_valid_archive_verifies(self):
        result = self.verify()
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        payload = json.loads(result.stdout)
        self.assertEqual(payload["verified"], True)
        self.assertEqual(payload["diffIdsVerified"], True)
        self.assertEqual(payload["imageTag"], TAG)
        self.assertEqual(payload["layers"], 1)
        self.assertEqual(payload["manifestDigest"], self.metadata["containerimage.digest"])
        self.assertEqual(payload["configDigest"], self.metadata["containerimage.config.digest"])
        self.assertGreater(payload["uncompressedBytes"], 0)

    def test_tampered_layer_bytes_fail(self):
        files = archive_files(self.archive)
        name = layer_blob_name(files, self.metadata)
        # Flip a byte inside the layer blob (diff_id mismatch).
        blob = bytearray(files[name])
        blob[-20] ^= 0xFF
        files[name] = bytes(blob)
        result = self.verify(archive=repack(files))
        self.assertNotEqual(result.returncode, 0)

    def test_missing_layer_blob_fails(self):
        files = archive_files(self.archive)
        removed = layer_blob_name(files, self.metadata)
        del files[removed]
        result = self.verify(archive=repack(files))
        self.assertNotEqual(result.returncode, 0)

    def test_extra_unexpected_entry_fails(self):
        files = archive_files(self.archive)
        files["evil.txt"] = b"x"
        result = self.verify(archive=repack(files))
        self.assertNotEqual(result.returncode, 0)

    def test_duplicate_entry_fails(self):
        # Craft a tar with the same name twice.
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w", format=tarfile.USTAR_FORMAT) as tar:
            for _ in range(2):
                info = tarfile.TarInfo("index.json")
                info.size = 2
                tar.addfile(info, io.BytesIO(b"{}"))
        result = self.verify(archive=buffer.getvalue())
        self.assertNotEqual(result.returncode, 0)

    def test_symlink_entry_fails(self):
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w", format=tarfile.USTAR_FORMAT) as tar:
            info = tarfile.TarInfo("blobs/sha256/" + "a" * 64)
            info.type = tarfile.SYMTYPE
            info.linkname = "/etc/passwd"
            tar.addfile(info)
        result = self.verify(archive=buffer.getvalue())
        self.assertNotEqual(result.returncode, 0)

    def test_wrong_repotag_fails(self):
        result = self.verify(tag="other:9")
        self.assertNotEqual(result.returncode, 0)

    # ---- canonical image-name handling (namespaced tags)

    def test_worker_namespaced_tag_verifies(self):
        archive, metadata = build_fixture(
            tag=WORKER_TAG, image_name=WORKER_IMAGE_NAME
        )
        result = self.verify(
            archive=archive, metadata=metadata, tag=WORKER_TAG
        )
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        payload = json.loads(result.stdout)
        self.assertEqual(payload["imageTag"], WORKER_TAG)

    def test_namespaced_tag_rejects_library_substitution(self):
        archive, metadata = build_fixture(
            tag=WORKER_TAG,
            image_name="docker.io/library/" + WORKER_TAG,
        )
        result = self.verify(
            archive=archive, metadata=metadata, tag=WORKER_TAG
        )
        self.assertNotEqual(result.returncode, 0)

    def test_namespaced_tag_rejects_unnormalized_name(self):
        archive, metadata = build_fixture(
            tag=WORKER_TAG, image_name=WORKER_TAG
        )
        result = self.verify(
            archive=archive, metadata=metadata, tag=WORKER_TAG
        )
        self.assertNotEqual(result.returncode, 0)

    def test_namespaced_tag_rejects_foreign_registry(self):
        archive, metadata = build_fixture(
            tag=WORKER_TAG,
            image_name="evil.example.com/" + WORKER_TAG,
        )
        result = self.verify(
            archive=archive, metadata=metadata, tag=WORKER_TAG
        )
        self.assertNotEqual(result.returncode, 0)

    def test_namespaced_tag_rejects_tag_substitution(self):
        archive, metadata = build_fixture(
            tag=WORKER_TAG, image_name=WORKER_IMAGE_NAME
        )
        # Same repo, different tag -> RepoTags and imageTag
        # binding must both fail.
        result = self.verify(
            archive=archive,
            metadata=metadata,
            tag=WORKER_TAG[:-1] + "9",
        )
        self.assertNotEqual(result.returncode, 0)

    def test_localhost_registry_tag_verifies(self):
        tag = "localhost/team/app:1"
        archive, metadata = build_fixture(
            tag=tag, image_name=tag
        )
        result = self.verify(archive=archive, metadata=metadata, tag=tag)
        self.assertEqual(result.returncode, 0, result.stderr.decode())

    def test_docker_io_explicit_single_component_normalizes(self):
        # docker.io/x:1 canonicalizes to docker.io/library/x:1
        tag = "docker.io/x:1"
        archive, metadata = build_fixture(
            tag=tag, image_name="docker.io/library/x:1"
        )
        result = self.verify(archive=archive, metadata=metadata, tag=tag)
        self.assertEqual(result.returncode, 0, result.stderr.decode())

    def test_metadata_digest_mismatch_fails(self):
        bad = dict(self.metadata)
        bad["containerimage.digest"] = "sha256:" + "0" * 64
        bad["containerimage.descriptor"] = dict(
            bad["containerimage.descriptor"],
            digest="sha256:" + "0" * 64,
        )
        result = self.verify(metadata=bad)
        self.assertNotEqual(result.returncode, 0)

    def test_foreign_image_name_fails(self):
        archive, metadata = build_fixture(image_name="docker.io/evil/other:1")
        result = self.verify(archive=archive, metadata=metadata)
        self.assertNotEqual(result.returncode, 0)

    def test_too_many_entries_fails(self):
        files = archive_files(self.archive)
        for i in range(600):
            files[f"blobs/sha256/{i:064x}"] = b"x"
        result = self.verify(archive=repack(files))
        self.assertNotEqual(result.returncode, 0)

    def test_duplicate_json_key_fails(self):
        files = archive_files(self.archive)
        index = files["index.json"]
        # Inject a duplicate key into index.json raw bytes.
        text = index.decode()
        text = text.replace('"schemaVersion":2', '"schemaVersion":2,"schemaVersion":2', 1)
        files["index.json"] = text.encode()
        # index.json content changed -> not digest-bound, so it
        # parses; duplicate key must be rejected by unique_object.
        result = self.verify(archive=repack(files))
        self.assertNotEqual(result.returncode, 0)

    def test_garbage_archive_fails(self):
        result = self.verify(archive=b"not a tar at all")
        self.assertNotEqual(result.returncode, 0)


class VerifiedArtifactStreamTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name
        self.archive, self.metadata = build_fixture()

    def tearDown(self):
        self.tmp.cleanup()

    def run_stream(self, archive=None, metadata=None, tag=TAG):
        archive_path, metadata_path = write_fixture(
            self.dir,
            self.archive if archive is None else archive,
            self.metadata if metadata is None else metadata,
        )
        return subprocess.run(
            [
                sys.executable,
                "-I",
                "-B",
                str(STREAM),
                str(archive_path),
                str(metadata_path),
                tag,
            ],
            capture_output=True,
            timeout=180,
        )

    def test_valid_stream_emits_control_and_bytes(self):
        archive_bytes = self.archive
        result = self.run_stream()
        self.assertEqual(result.returncode, 0, result.stderr.decode())

        stderr_lines = [
            line for line in result.stderr.decode().splitlines() if line.strip()
        ]
        self.assertEqual(len(stderr_lines), 1)
        control = json.loads(stderr_lines[0])
        self.assertEqual(control["type"], "verified")
        self.assertEqual(control["size"], len(archive_bytes))
        self.assertEqual(
            control["sha256"], hashlib.sha256(archive_bytes).hexdigest()
        )
        self.assertEqual(control["metadata"]["imageTag"], TAG)
        self.assertEqual(control["metadata"]["verified"], True)
        self.assertEqual(result.stdout, archive_bytes)

    def test_tampered_archive_fails_before_control(self):
        files = archive_files(self.archive)
        name = layer_blob_name(files, self.metadata)
        blob = bytearray(files[name])
        blob[-20] ^= 0xFF
        files[name] = bytes(blob)
        result = self.run_stream(archive=repack(files))
        self.assertNotEqual(result.returncode, 0)
        # No verified control record may be emitted.
        for line in result.stderr.decode().splitlines():
            record = json.loads(line)
            self.assertNotEqual(record.get("type"), "verified")
        self.assertEqual(result.stdout, b"")

    def test_wrong_tag_fails(self):
        result = self.run_stream(tag="other:9")
        self.assertNotEqual(result.returncode, 0)

    def test_namespaced_worker_tag_stream_verifies(self):
        archive, metadata = build_fixture(
            tag=WORKER_TAG, image_name=WORKER_IMAGE_NAME
        )
        result = self.run_stream(
            archive=archive, metadata=metadata, tag=WORKER_TAG
        )
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        control = json.loads(
            result.stderr.decode().splitlines()[0]
        )
        self.assertEqual(control["metadata"]["imageTag"], WORKER_TAG)
        self.assertEqual(result.stdout, archive)


class SealedFdVerifyTest(unittest.TestCase):
    """Exercise the --sealed-fd path used by the stream helper."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name
        self.archive, self.metadata = build_fixture()
        import importlib.util

        spec = importlib.util.spec_from_file_location(
            "sealed_artifact", SRC / "sealed-artifact.py"
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.sealed_artifact = module.sealed_artifact

    def tearDown(self):
        self.tmp.cleanup()

    def test_sealed_fd_verification_passes(self):
        archive_path, metadata_path = write_fixture(
            self.dir, self.archive, self.metadata
        )
        with self.sealed_artifact(str(archive_path)) as artifact:
            result = subprocess.run(
                [
                    sys.executable,
                    "-I",
                    "-B",
                    str(VERIFY),
                    "--sealed-fd",
                    str(artifact["fd"]),
                    str(metadata_path),
                    TAG,
                ],
                pass_fds=(artifact["fd"],),
                capture_output=True,
                timeout=120,
            )
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        payload = json.loads(result.stdout)
        self.assertEqual(payload["verified"], True)

    def test_unsealed_fd_rejected(self):
        archive_path, metadata_path = write_fixture(
            self.dir, self.archive, self.metadata
        )
        fd = os.open(archive_path, os.O_RDONLY)
        try:
            result = subprocess.run(
                [
                    sys.executable,
                    "-I",
                    "-B",
                    str(VERIFY),
                    "--sealed-fd",
                    str(fd),
                    str(metadata_path),
                    TAG,
                ],
                pass_fds=(fd,),
                capture_output=True,
                timeout=120,
            )
        finally:
            os.close(fd)
        self.assertNotEqual(result.returncode, 0)


class SealedArtifactTest(unittest.TestCase):
    """Direct behavioral tests for sealed-artifact.py."""

    PAYLOAD = b"sealed artifact payload\n" * 128

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name
        self.path = os.path.join(self.dir, "artifact.bin")
        with open(self.path, "wb") as stream:
            stream.write(self.PAYLOAD)

        import fcntl  # noqa: F401  (Linux-only; suite skips otherwise)
        import importlib.util

        spec = importlib.util.spec_from_file_location(
            "sealed_artifact", SRC / "sealed-artifact.py"
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.module = module
        self.sealed_artifact = module.sealed_artifact
        self.max_sealed = module.MAX_SEALED_BYTES

    def tearDown(self):
        self.tmp.cleanup()

    def test_snapshot_content_size_and_digest(self):
        with self.sealed_artifact(self.path) as artifact:
            self.assertEqual(artifact["size"], len(self.PAYLOAD))
            self.assertEqual(
                artifact["sha256"],
                hashlib.sha256(self.PAYLOAD).hexdigest(),
            )
            self.assertEqual(
                os.pread(artifact["fd"], artifact["size"], 0),
                self.PAYLOAD,
            )

    def test_fd_is_fully_sealed_and_rejects_writes(self):
        import fcntl

        with self.sealed_artifact(self.path) as artifact:
            seals = fcntl.fcntl(
                artifact["fd"], fcntl.F_GET_SEALS
            )
            self.assertEqual(
                seals & self.module.REQUIRED_SEALS,
                self.module.REQUIRED_SEALS,
            )
            with self.assertRaises(OSError):
                os.write(artifact["fd"], b"x")

    def test_fd_closed_after_context_exit(self):
        with self.sealed_artifact(self.path) as artifact:
            fd = artifact["fd"]
        with self.assertRaises(OSError):
            os.fstat(fd)

    def test_relative_path_rejected(self):
        with self.assertRaises(ValueError) as ctx:
            with self.sealed_artifact("relative/artifact.bin"):
                pass
        self.assertIn("INVALID_ARTIFACT_PATH", str(ctx.exception))

    def test_directory_rejected(self):
        with self.assertRaises(ValueError) as ctx:
            with self.sealed_artifact(self.dir):
                pass
        self.assertIn("NOT_REGULAR_FILE", str(ctx.exception))

    def test_missing_file_rejected(self):
        with self.assertRaises(OSError):
            with self.sealed_artifact(
                os.path.join(self.dir, "absent.bin")
            ):
                pass

    def test_empty_file_rejected(self):
        empty = os.path.join(self.dir, "empty.bin")
        open(empty, "wb").close()
        with self.assertRaises(ValueError) as ctx:
            with self.sealed_artifact(empty):
                pass
        self.assertIn("INVALID_ARTIFACT_SIZE", str(ctx.exception))

    def test_size_limit_enforced(self):
        with self.assertRaises(ValueError) as ctx:
            with self.sealed_artifact(self.path, max_bytes=16):
                pass
        self.assertIn("INVALID_ARTIFACT_SIZE", str(ctx.exception))

    def test_invalid_max_bytes_rejected(self):
        for bad in (0, -1, self.max_sealed + 1, "1024", None):
            with self.assertRaises(ValueError) as ctx:
                with self.sealed_artifact(self.path, max_bytes=bad):
                    pass
            self.assertIn("INVALID_ARTIFACT_LIMIT", str(ctx.exception))

    def test_symlink_rejected(self):
        link = os.path.join(self.dir, "link.bin")
        os.symlink(self.path, link)
        with self.assertRaises(OSError):
            with self.sealed_artifact(link):
                pass

    def test_metadata_size_bound_accepted(self):
        # The stream helper seals metadata with a 64 KiB cap.
        small = os.path.join(self.dir, "metadata.json")
        with open(small, "wb") as stream:
            stream.write(b"{}")
        with self.sealed_artifact(small, 64 * 1024) as artifact:
            self.assertEqual(artifact["size"], 2)


if __name__ == "__main__":
    unittest.main()
