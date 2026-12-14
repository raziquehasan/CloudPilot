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

REPO = "raziquehasan/CloudPilot"
IMAGE = "ghcr.io/raziquehasan/cloudpilot-isolated-backend"
WORKFLOW = f"{REPO}/.github/workflows/isolated-backend-release.yml"
BASE = "docker.io/library/node"
BASE_INDEX = "sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498"
BASE_MANIFEST = "sha256:ffa7e4953a77541cb9a9fc153ef4a55087b4d2c6af82fe8395b95beff5465f91"
SHA = r"[a-f0-9]{40}"
DIGEST = r"sha256:[a-f0-9]{64}"
PROVENANCE_TYPES = {"https://slsa.dev/provenance/v0.2", "https://slsa.dev/provenance/v1"}
release = runpy.run_path(str(Path(__file__).with_name("cloudpilot-release-verify.py")))
check, Refusal, json_object = (release[k] for k in ("check", "Refusal", "json_object"))


def read_json(raw):
    return json.loads(raw, object_pairs_hook=json_object)


def run(*args):
    return subprocess.run(args, check=True, timeout=90, stdout=subprocess.PIPE).stdout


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


def approved_image(commit, path, signature, public_key, key_digest, reference_only=False):
    with path.open("rb") as source:
        raw = source.read(4097)
    check(len(raw) <= 4096, "oversized-backend-release-receipt")
    release["verify_signature"](raw, signature, public_key, key_digest)
    receipt = read_json(raw)
    validate_receipt(receipt, commit)
    if reference_only:
        return receipt["image"]
    local, = read_json(run("docker", "--host", "unix:///var/run/docker.sock", "image", "inspect", receipt["image_id"]))
    labels = local["Config"]["Labels"]
    check(local["Id"] == receipt["image_id"] and local["Os"] == "linux" and local["Architecture"] == "amd64"
          and labels.get("org.opencontainers.image.source") == f"https://github.com/{REPO}"
          and labels.get("org.opencontainers.image.revision") == commit, "backend-local-image-mismatch")
    return receipt["image_id"]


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
    verify.add_argument("--reference-only", action="store_true")
    args = parser.parse_args()
    try:
        if args.action == "review":
            receipt = review(args.commit, args.image)
            validate_receipt(receipt, args.commit)
            print(json.dumps(receipt, sort_keys=True))
        else:
            print(approved_image(args.commit, args.receipt, args.signature, args.public_key,
                                 args.key_digest, args.reference_only))
    except Refusal as error:
        print(f"NO-GO [{error}]", file=sys.stderr)
        return 1
    except (OSError, ValueError, AttributeError, KeyError, TypeError, subprocess.SubprocessError):
        print("NO-GO [unavailable-or-invalid-backend-release-evidence]", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
