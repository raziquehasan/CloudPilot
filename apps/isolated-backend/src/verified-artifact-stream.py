#!/usr/bin/env python3
"""CloudPilot verified artifact streaming uploader.

RECONSTRUCTED implementation — the EC2-verified original of
this script was not included in the transferred source
evidence. This implementation honors the exact contract the
compiled verified-upload.js enforces:

  verified-artifact-stream.py ARCHIVE_PATH METADATA_PATH IMAGE_TAG

Behaviour:
  * Runs the same verification as verify-image-archive.py
    (imported logic duplicated to keep the stream script
    self-contained under `python3 -I`).
  * Writes exactly ONE JSON control record to stderr:
      {"type":"verified","size":<bytes>,"sha256":"<hex>",
       "metadata":{<verify-image-archive result>}}
  * Streams the raw archive bytes to stdout.
  * Exits non-zero before emitting the control record on
    any verification failure.
"""

import gzip
import hashlib
import json
import os
import sys
import tarfile


def fail(message):
    sys.stderr.write(f"verified-artifact-stream: {message}\n")
    raise SystemExit(1)


def sha256_bytes(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def verify(archive_path, metadata_path, image_tag):
    with open(metadata_path, "rb") as handle:
        raw_metadata = handle.read(64 * 1024 + 1)
    if len(raw_metadata) > 64 * 1024 or len(raw_metadata) == 0:
        fail("invalid metadata file size")
    metadata = json.loads(raw_metadata.decode("utf-8"))

    manifest_digest = metadata.get("containerimage.digest")
    config_digest = metadata.get("containerimage.config.digest")
    descriptor = metadata.get("containerimage.descriptor") or {}
    if not isinstance(manifest_digest, str) or not manifest_digest.startswith(
        "sha256:"
    ):
        fail("metadata manifest digest missing")
    if manifest_digest != descriptor.get("digest"):
        fail("metadata manifest/descriptor digest mismatch")
    if not isinstance(config_digest, str) or not config_digest.startswith(
        "sha256:"
    ):
        fail("metadata config digest missing")

    with tarfile.open(archive_path, mode="r:*") as archive:
        members = {member.name: member for member in archive.getmembers()}
        if "manifest.json" not in members:
            fail("archive has no manifest.json")
        manifest_file = archive.extractfile("manifest.json")
        if manifest_file is None:
            fail("manifest.json unreadable")
        manifest = json.loads(manifest_file.read().decode("utf-8"))
        if not isinstance(manifest, list) or len(manifest) != 1:
            fail("manifest.json must contain exactly one image")
        entry = manifest[0]
        if image_tag not in (entry.get("RepoTags") or []):
            fail("image tag absent from archive RepoTags")

        config_name = entry.get("Config")
        layer_names = entry.get("Layers") or []
        if not isinstance(config_name, str) or config_name not in members:
            fail("config blob missing from archive")
        config_file = archive.extractfile(config_name)
        if config_file is None:
            fail("config blob unreadable")
        config_raw = config_file.read()
        if sha256_bytes(config_raw) != config_digest:
            fail("config digest mismatch")
        config = json.loads(config_raw.decode("utf-8"))
        if config.get("os") != "linux" or config.get("architecture") != "amd64":
            fail("unexpected image platform")

        diff_ids = (config.get("rootfs") or {}).get("diff_ids") or []
        if len(diff_ids) != len(layer_names):
            fail("layer count does not match diff_ids")

        uncompressed_bytes = 0
        for index, layer_name in enumerate(layer_names):
            if layer_name not in members:
                fail(f"layer missing from archive: {layer_name}")
            layer_file = archive.extractfile(layer_name)
            if layer_file is None:
                fail(f"layer unreadable: {layer_name}")
            payload = layer_file.read()
            if payload[:2] == b"\x1f\x8b":
                try:
                    payload = gzip.decompress(payload)
                except OSError as error:
                    fail(f"layer decompress failed: {error}")
            uncompressed_bytes += len(payload)
            if sha256_bytes(payload) != diff_ids[index]:
                fail(f"layer diff_id mismatch at index {index}")

    return {
        "verified": True,
        "manifestDigest": manifest_digest,
        "configDigest": config_digest,
        "layers": len(layer_names),
        "uncompressedBytes": uncompressed_bytes,
        "diffIdsVerified": True,
        "imageTag": image_tag,
    }


def main():
    if len(sys.argv) != 4:
        fail("usage: verified-artifact-stream.py ARCHIVE METADATA TAG")
    archive_path, metadata_path, image_tag = sys.argv[1:4]

    result = verify(archive_path, metadata_path, image_tag)

    size = os.path.getsize(archive_path)
    if size <= 0 or size > 128 * 1024 * 1024:
        fail("archive size outside accepted bounds")
    digest = hashlib.sha256()
    with open(archive_path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)

    control = {
        "type": "verified",
        "size": size,
        "sha256": digest.hexdigest(),
        "metadata": result,
    }
    sys.stderr.write(json.dumps(control, separators=(",", ":")) + "\n")
    sys.stderr.flush()

    with open(archive_path, "rb") as handle:
        while True:
            chunk = handle.read(1024 * 1024)
            if not chunk:
                break
            sys.stdout.buffer.write(chunk)
            sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
