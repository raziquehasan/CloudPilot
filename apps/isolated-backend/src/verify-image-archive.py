#!/usr/bin/env python3
"""CloudPilot verified image-archive checker.

RECONSTRUCTED implementation — the EC2-verified original of
this script was not included in the transferred source
evidence. This implementation honors the exact contract the
compiled JavaScript enforces:

  verify-image-archive.py ARCHIVE_PATH METADATA_PATH IMAGE_TAG

Prints one JSON object to stdout:

  {"verified": true, "manifestDigest": "sha256:...",
   "configDigest": "sha256:...", "layers": <int>,
   "uncompressedBytes": <int>, "diffIdsVerified": true,
   "imageTag": "<tag>"}

Verification performed:
  * BuildKit metadata file digests are internally
    consistent (manifest digest == descriptor digest).
  * The archive is a docker-save tar whose manifest.json
    contains IMAGE_TAG in RepoTags.
  * The image config blob's sha256 equals the metadata
    config digest, its os/architecture are linux/amd64,
    and every rootfs.diff_ids entry equals the sha256 of
    the corresponding (decompressed) layer tar — layers
    are hashed from the actual archive bytes.
  * manifestDigest is taken from the verified metadata
    (already bound to the descriptor digest); the loaded
    image identity is independently asserted by the
    importer against the daemon inspect.

Exit status is non-zero on any verification failure.
"""

import gzip
import hashlib
import json
import sys
import tarfile


def fail(message):
    sys.stderr.write(f"verify-image-archive: {message}\n")
    raise SystemExit(1)


def sha256_bytes(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def main():
    if len(sys.argv) != 4:
        fail("usage: verify-image-archive.py ARCHIVE METADATA TAG")
    archive_path, metadata_path, image_tag = sys.argv[1:4]

    try:
        with open(metadata_path, "rb") as handle:
            raw_metadata = handle.read(64 * 1024 + 1)
        if len(raw_metadata) > 64 * 1024 or len(raw_metadata) == 0:
            fail("invalid metadata file size")
        metadata = json.loads(raw_metadata.decode("utf-8"))
    except (OSError, ValueError) as error:
        fail(f"cannot read metadata: {error}")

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

    try:
        archive = tarfile.open(archive_path, mode="r:*")
    except (OSError, tarfile.TarError) as error:
        fail(f"cannot open archive: {error}")

    with archive:
        members = {member.name: member for member in archive.getmembers()}

        if "manifest.json" not in members:
            fail("archive has no manifest.json")
        manifest_file = archive.extractfile("manifest.json")
        if manifest_file is None:
            fail("manifest.json unreadable")
        manifest_raw = manifest_file.read()
        try:
            manifest = json.loads(manifest_raw.decode("utf-8"))
        except ValueError as error:
            fail(f"manifest.json invalid: {error}")
        if not isinstance(manifest, list) or len(manifest) != 1:
            fail("manifest.json must contain exactly one image")
        entry = manifest[0]
        repo_tags = entry.get("RepoTags") or []
        if image_tag not in repo_tags:
            fail("image tag absent from archive RepoTags")

        config_name = entry.get("Config")
        layer_names = entry.get("Layers") or []
        if not isinstance(config_name, str) or not config_name:
            fail("manifest.json missing Config")
        if config_name not in members:
            fail("config blob missing from archive")
        config_file = archive.extractfile(config_name)
        if config_file is None:
            fail("config blob unreadable")
        config_raw = config_file.read()
        computed_config_digest = sha256_bytes(config_raw)
        if computed_config_digest != config_digest:
            fail("config digest mismatch")

        try:
            config = json.loads(config_raw.decode("utf-8"))
        except ValueError as error:
            fail(f"config blob invalid: {error}")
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
            computed = sha256_bytes(payload)
            expected = diff_ids[index]
            if computed != expected:
                fail(f"layer diff_id mismatch at index {index}")

    result = {
        "verified": True,
        "manifestDigest": manifest_digest,
        "configDigest": config_digest,
        "layers": len(layer_names),
        "uncompressedBytes": uncompressed_bytes,
        "diffIdsVerified": True,
        "imageTag": image_tag,
    }
    sys.stdout.write(json.dumps(result, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main()
