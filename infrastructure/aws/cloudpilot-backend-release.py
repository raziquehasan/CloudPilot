#!/usr/bin/env python3
"""Review an attested backend image and verify its signed deployment receipt."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tarfile
import tempfile

REPO = "raziquehasan/CloudPilot"
IMAGE = "ghcr.io/raziquehasan/cloudpilot-isolated-backend"
WORKFLOW = f"{REPO}/.github/workflows/isolated-backend-release.yml"
BASE = "docker.io/library/node"
BASE_INDEX = "sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498"
BASE_MANIFEST = "sha256:ffa7e4953a77541cb9a9fc153ef4a55087b4d2c6af82fe8395b95beff5465f91"
SHA = r"[a-f0-9]{40}"
DIGEST = r"sha256:[a-f0-9]{64}"
PLATFORM = "linux/amd64"
LOCAL_DOCKER = ("docker", "--host", "unix:///var/run/docker.sock")
PROVENANCE_TYPES = {"https://slsa.dev/provenance/v0.2", "https://slsa.dev/provenance/v1"}
release = runpy.run_path(str(Path(__file__).with_name("cloudpilot-release-verify.py")))
check, Refusal, json_object = (release[k] for k in ("check", "Refusal", "json_object"))


def read_json(raw):
    return json.loads(raw, object_pairs_hook=json_object)


def run(*args):
    return subprocess.run(args, check=True, timeout=90, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout


def matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def valid_image(image):
    return matches(re.escape(IMAGE) + "@" + DIGEST, image)


def registry_document(repository, digest):
    check(matches(DIGEST, digest), "invalid-backend-image-digest")
    raw = run("docker", "buildx", "imagetools", "inspect", "--raw", f"{repository}@{digest}")
    check("sha256:" + hashlib.sha256(raw).hexdigest() == digest, "backend-registry-digest-mismatch")
    document = read_json(raw)
    check(type(document.get("schemaVersion")) is int and document["schemaVersion"] == 2,
          "invalid-backend-oci-document")
    return document


def amd64_manifest(index):
    matches_platform = [entry["digest"] for entry in index["manifests"]
                        if entry.get("platform", {}).get("os") == "linux"
                        and entry["platform"].get("architecture") == "amd64"]
    check(len(matches_platform) == 1, "unverified-backend-linux-amd64-manifest")
    return matches_platform[0]


def layer_digests(manifest):
    layers = [entry["digest"] for entry in manifest["layers"]]
    check(layers and all(matches(DIGEST, digest) for digest in layers), "invalid-backend-layer")
    return layers


def review(commit, image):
    check(matches(SHA, commit) and valid_image(image), "invalid-backend-release-target")
    run("gh", "attestation", "verify", f"oci://{image}", "--repo", REPO,
        "--signer-workflow", WORKFLOW, "--source-ref", "refs/heads/main",
        "--source-digest", commit, "--signer-digest", commit, "--deny-self-hosted-runners",
        "--predicate-type", "https://slsa.dev/provenance/v1")
    index = registry_document(IMAGE, image.split("@", 1)[1])
    platform = amd64_manifest(index)
    provenance = [entry["digest"] for entry in index["manifests"]
                  if entry.get("annotations", {}).get("vnd.docker.reference.type") == "attestation-manifest"
                  and entry["annotations"].get("vnd.docker.reference.digest") == platform]
    check(len(provenance) == 1, "missing-backend-buildkit-provenance")
    attestation = registry_document(IMAGE, provenance[0])
    check(any(layer.get("annotations", {}).get("in-toto.io/predicate-type") in PROVENANCE_TYPES
              for layer in attestation["layers"]), "missing-backend-buildkit-provenance")

    base_index = registry_document(BASE, BASE_INDEX)
    check(amd64_manifest(base_index) == BASE_MANIFEST, "backend-base-platform-mismatch")
    base_layers = layer_digests(registry_document(BASE, BASE_MANIFEST))
    built = registry_document(IMAGE, platform)
    check(layer_digests(built)[:len(base_layers)] == base_layers, "backend-base-layer-mismatch")
    return dict(format=1, commit=commit, image=image, platform_manifest=platform,
                image_id=built["config"]["digest"], base_index=BASE_INDEX, base_manifest=BASE_MANIFEST)


def validate_receipt(receipt, commit):
    check(isinstance(receipt, dict) and set(receipt) == {
        "format", "commit", "image", "platform_manifest", "image_id", "base_index", "base_manifest",
    } and type(receipt["format"]) is int and receipt["format"] == 1
        and matches(SHA, commit) and receipt["commit"] == commit and valid_image(receipt["image"])
        and matches(DIGEST, receipt["platform_manifest"]) and matches(DIGEST, receipt["image_id"])
        and receipt["base_index"] == BASE_INDEX and receipt["base_manifest"] == BASE_MANIFEST,
        "invalid-backend-release-receipt")


def local_inspect(kind, reference, *, platform=False):
    options = ("--platform", PLATFORM) if platform else ()
    rows = read_json(run(*LOCAL_DOCKER, kind, "inspect", *options, reference))
    check(isinstance(rows, list) and len(rows) == 1, "ambiguous-backend-local-identity")
    return rows[0]


def uses_containerd():
    status = read_json(run(*LOCAL_DOCKER, "info", "--format", "{{json .DriverStatus}}"))
    drivers = [value for key, value in status or [] if key == "driver-type"]
    check(drivers in ([], ["io.containerd.snapshotter.v1"]), "unsupported-backend-image-store")
    return bool(drivers)


def blob_name(digest):
    check(matches(DIGEST, digest), "invalid-backend-image-digest")
    return "blobs/sha256/" + digest.split(":", 1)[1]


def saved_member(archive, members, name):
    member = members.get(name)
    check(member is not None and member.isfile(), "missing-backend-local-content")
    return archive.extractfile(member)


def saved_json(archive, members, name, digest=None):
    with saved_member(archive, members, name) as stream:
        raw = stream.read(1_048_577)
    check(len(raw) <= 1_048_576, "oversized-backend-local-metadata")
    if digest is not None:
        check("sha256:" + hashlib.sha256(raw).hexdigest() == digest, "backend-local-digest-mismatch")
    return read_json(raw)


def check_saved_layers(archive, members, paths, digests):
    check(isinstance(paths, list) and isinstance(digests, list) and paths
          and len(paths) == len(digests), "invalid-backend-local-layers")
    for path, digest in zip(paths, digests):
        check(matches(DIGEST, digest), "invalid-backend-local-layers")
        with saved_member(archive, members, path) as stream:
            check("sha256:" + hashlib.file_digest(stream, "sha256").hexdigest() == digest,
                  "backend-local-layer-digest-mismatch")


def check_manifest(index, manifest, receipt):
    check(index.get("schemaVersion") == 2 and manifest.get("schemaVersion") == 2
          and amd64_manifest(index) == receipt["platform_manifest"], "backend-platform-manifest-mismatch")
    check(manifest["config"]["digest"] == receipt["image_id"], "backend-config-digest-mismatch")


def check_local_archive(archive, receipt, containerd):
    members = {member.name: member for member in archive.getmembers()}
    check(len(members) == len(archive.members), "ambiguous-backend-local-content")
    index_digest = receipt["image"].split("@", 1)[1]
    platform_digest = receipt["platform_manifest"]
    config_digest = receipt["image_id"]  # Receipt format 1 signs the OCI config digest under this legacy field name.
    if containerd:
        root = saved_json(archive, members, "index.json")
        check([entry["digest"] for entry in root["manifests"]] == [index_digest], "backend-local-index-mismatch")
        index = saved_json(archive, members, blob_name(index_digest), index_digest)
        manifest = saved_json(archive, members, blob_name(platform_digest), platform_digest)
        check_manifest(index, manifest, receipt)
        config = saved_json(archive, members, blob_name(config_digest), config_digest)
        layers = layer_digests(manifest)
        check_saved_layers(archive, members, [blob_name(digest) for digest in layers], layers)
    else:
        # The classic graphdriver discards registry manifests and exports uncompressed layers.
        # Verify its saved config and filesystem, then link those exact bytes to the signed OCI graph.
        saved, = saved_json(archive, members, "manifest.json")
        config = saved_json(archive, members, saved["Config"], config_digest)
        diff_ids = config["rootfs"]["diff_ids"]
        if "index.json" in members:
            local_index = saved_json(archive, members, "index.json")
            descriptor, = local_index["manifests"]
            local_digest = descriptor["digest"]
            local_manifest = saved_json(archive, members, blob_name(local_digest), local_digest)
            check(local_manifest["config"]["digest"] == config_digest and layer_digests(local_manifest) == diff_ids,
                  "backend-classic-export-mismatch")
        check_saved_layers(archive, members, saved["Layers"], diff_ids)
        index = registry_document(IMAGE, index_digest)
        manifest = registry_document(IMAGE, platform_digest)
        check_manifest(index, manifest, receipt)
        check(len(layer_digests(manifest)) == len(diff_ids), "backend-local-layer-count-mismatch")
    return config


def local_config(receipt, containerd):
    # Saving the exact index without --platform preserves its bytes on containerd. A filtered
    # export can replace it with a synthetic index. Only the approved platform's blobs are used.
    with tempfile.TemporaryFile() as output:
        subprocess.run([*LOCAL_DOCKER, "image", "save", receipt["image"]], check=True,
                       timeout=180, stdout=output)
        output.seek(0)
        with tarfile.open(fileobj=output, mode="r:") as archive:
            return check_local_archive(archive, receipt, containerd)


def approved_image(commit, path, signature, public_key, key_digest, reference_only=False, container=None):
    with path.open("rb") as source:
        raw = source.read(4097)
    check(len(raw) <= 4096, "oversized-backend-release-receipt")
    release["verify_signature"](raw, signature, public_key, key_digest)
    receipt = read_json(raw)
    validate_receipt(receipt, commit)
    if reference_only:
        check(container is None, "container-verification-requires-local-image")
        return receipt["image"]
    containerd = uses_containerd()
    local = local_inspect("image", receipt["image"], platform=containerd)
    inspected_id = receipt["platform_manifest"] if containerd else receipt["image_id"]
    check(local["Id"] == inspected_id and local["Os"] == "linux" and local["Architecture"] == "amd64"
          and receipt["image"] in local["RepoDigests"], "backend-local-image-mismatch")
    if containerd:
        check(local["Descriptor"]["digest"] == inspected_id, "backend-local-platform-mismatch")
    config = local_config(receipt, containerd)
    labels = config["config"]["Labels"]
    check(config["os"] == "linux" and config["architecture"] == "amd64"
          and local["RootFS"]["Layers"] == config["rootfs"]["diff_ids"]
          and labels.get("org.opencontainers.image.source") == f"https://github.com/{REPO}"
          and labels.get("org.opencontainers.image.revision") == commit, "backend-local-config-mismatch")
    if container is not None:
        check(matches(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", container), "invalid-backend-container")
        actual = local_inspect("container", container)
        # On containerd, container inspect records the image target and selected manifest separately.
        runtime_id = receipt["image"].split("@", 1)[1] if containerd else inspected_id
        check(actual["Image"] == runtime_id and actual["Config"]["Image"] == receipt["image"],
              "backend-container-image-mismatch")
        if containerd:
            check(actual["ImageManifestDescriptor"]["digest"] == inspected_id, "backend-container-platform-mismatch")
    return receipt["image"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    draft = actions.add_parser("review")
    draft.add_argument("commit")
    draft.add_argument("image")
    verify = actions.add_parser("verify")
    verify.add_argument("commit")
    for name in ("receipt", "signature", "public_key"):
        verify.add_argument(name, type=Path)
    verify.add_argument("key_digest")
    target = verify.add_mutually_exclusive_group()
    target.add_argument("--reference-only", action="store_true")
    target.add_argument("--container", help="Also verify the created container's image identity")
    args = parser.parse_args()
    try:
        if args.action == "review":
            receipt = review(args.commit, args.image)
            validate_receipt(receipt, args.commit)
            print(json.dumps(receipt, sort_keys=True))
        else:
            print(approved_image(args.commit, args.receipt, args.signature, args.public_key,
                                 args.key_digest, args.reference_only, args.container))
    except Refusal as error:
        print(f"NO-GO [{error}]", file=sys.stderr)
        return 1
    except (OSError, ValueError, AttributeError, KeyError, TypeError, tarfile.TarError, subprocess.SubprocessError):
        print("NO-GO [unavailable-or-invalid-backend-release-evidence]", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
