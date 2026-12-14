"""Exercise signed image verification on disposable Docker containerd and classic stores."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import time
from urllib.request import Request, urlopen
from uuid import uuid4


HERE = Path(__file__).resolve().parent
IMAGE = "identity-registry:5000/backend"
COMMIT = "1" * 40
OTHER_COMMIT = "2" * 40
ENGINE = "docker:29.10.1-dind@sha256:637dfe00c0d4978768f4037864ecf8cb35f7a7ca6125f588fda21846f324141f"
REGISTRY = "registry:3@sha256:478f5cb50b0be69cec368703677c25cfc92f69b47dc35ad0d79f797f461f00d2"


def run(*args, timeout=90):
    return subprocess.check_output(args, timeout=timeout).decode().strip()


def docker(*args, **options):
    return run("docker", *args, **options)


def wait_for_engine(name):
    deadline = time.monotonic() + 70
    while time.monotonic() < deadline:
        result = subprocess.run(["docker", "exec", name, "docker", "info"], capture_output=True, timeout=10)
        if result.returncode == 0:
            return
        time.sleep(1)
    raise RuntimeError(docker("logs", name))


def exercise():
    if os.environ.get("CLOUDPILOT_DISPOSABLE_DOCKER") != "yes":
        raise RuntimeError("CLOUDPILOT_DISPOSABLE_DOCKER=yes is required")
    network = "cloudpilot-identity-" + uuid4().hex
    containers = []
    docker("network", "create", network)
    try:
        registry = docker("run", "-d", "--network", network, "--network-alias", "identity-registry", REGISTRY)
        containers.append(registry)
        engine_names = {}
        for store, enabled, driver in (("build", "true", "overlayfs"), ("containerd", "true", "overlayfs"),
                                       ("classic", "false", "overlay2")):
            name = docker("run", "-d", "--privileged", "--network", network, ENGINE, "dockerd",
                          "--host=unix:///var/run/docker.sock", "--insecure-registry=identity-registry:5000",
                          f"--feature=containerd-snapshotter={enabled}", f"--storage-driver={driver}")
            containers.append(name)
            engine_names[store] = name
        for name in engine_names.values():
            wait_for_engine(name)
            docker("exec", name, "apk", "add", "--quiet", "--no-cache", "python3", "openssl", timeout=150)
            docker("exec", name, "mkdir", "/fixture")
            for filename in (Path(__file__).name, "cloudpilot-backend-release.py", "cloudpilot-release-verify.py"):
                docker("cp", str(HERE / filename), name + ":/fixture/" + filename)
        fixture = f"/fixture/{Path(__file__).name}"
        for store, name in engine_names.items():
            result = docker("exec", name, "python3", "-IB", fixture, store, timeout=260)
            if result:
                print(result, flush=True)
    finally:
        try:
            if containers:
                docker("rm", "-fv", *reversed(containers))
        finally:
            docker("network", "rm", network)


def build_fixtures():
    (HERE / "Dockerfile").write_text("""FROM scratch
ARG TARGETARCH
ARG REVISION
COPY ${TARGETARCH} /fixture
LABEL org.opencontainers.image.source="https://github.com/raziquehasan/CloudPilot" \
      org.opencontainers.image.revision="${REVISION}"
CMD ["/fixture"]
""")
    for architecture in ("amd64", "arm64"):
        (HERE / architecture).write_text(architecture)
    for label, revision in (("approved", COMMIT), ("wrong-revision", OTHER_COMMIT)):
        docker("buildx", "build", "--quiet", "--platform", "linux/amd64,linux/arm64", "--provenance=mode=max",
               "--build-arg", f"REVISION={revision}", "--push", "--tag", f"{IMAGE}:{label}",
               str(HERE), timeout=140)


def test_store(store):
    backend = runpy.run_path(str(HERE / "cloudpilot-backend-release.py"))
    namespace = backend["approved_image"].__globals__
    namespace["IMAGE"] = IMAGE
    is_containerd = store == "containerd"
    assert backend["uses_containerd"]() == is_containerd
    assert docker("version", "--format", "{{.Server.Version}}") == "29.10.1"
    assert docker("info", "--format", "{{.Driver}}") == ("overlayfs" if is_containerd else "overlay2")
    real_run = namespace["run"]

    def fixture_manifest(value):
        media_types = ("application/vnd.oci.image.index.v1+json", "application/vnd.oci.image.manifest.v1+json",
                       "application/vnd.docker.distribution.manifest.list.v2+json",
                       "application/vnd.docker.distribution.manifest.v2+json")
        request = Request(f"http://{IMAGE.split('/')[0]}/v2/backend/manifests/{value}",
                          headers={"Accept": ", ".join(media_types)})
        with urlopen(request, timeout=15) as response:
            return response.read()

    def fixture_run(*args):
        # The isolated fixture registry uses HTTP on an unpublished bridge. Retain all byte-level
        # registry verification, and run all Docker image operations against the real fixture daemon.
        if args[:5] == ("docker", "buildx", "imagetools", "inspect", "--raw"):
            repository, digest = args[-1].split("@", 1)
            assert repository == IMAGE
            return fixture_manifest(digest)
        return real_run(*args)

    namespace["run"] = fixture_run

    def raw_digest(payload):
        return "sha256:" + hashlib.sha256(payload).hexdigest()

    def receipt_for(tag):
        raw = fixture_manifest(tag)
        digest = raw_digest(raw)
        index = json.loads(raw)
        manifest = backend["amd64_manifest"](index)
        arm64, = [entry["digest"] for entry in index["manifests"]
                  if entry.get("platform", {}).get("architecture") == "arm64"]
        attestation, = [entry["digest"] for entry in index["manifests"]
                        if entry.get("annotations", {}).get("vnd.docker.reference.digest") == manifest]
        proof = backend["registry_document"](IMAGE, attestation)
        assert any(layer.get("annotations", {}).get("in-toto.io/predicate-type") in backend["PROVENANCE_TYPES"]
                   for layer in proof["layers"])
        config = backend["registry_document"](IMAGE, manifest)["config"]["digest"]
        assert len({digest, manifest, config}) == 3
        return dict(format=1, commit=COMMIT, image=f"{IMAGE}@{digest}", platform_manifest=manifest, image_id=config,
                    base_index=backend["BASE_INDEX"], base_manifest=backend["BASE_MANIFEST"]), arm64

    output, signature, public, private = (HERE / name for name in ("receipt", "sig", "pub", "key"))
    subprocess.run(["openssl", "genpkey", "-algorithm", "RSA", "-out", str(private)],
                   check=True, capture_output=True, timeout=20)
    run("openssl", "pkey", "-in", str(private), "-pubout", "-out", str(public))
    key_digest = hashlib.sha256(public.read_bytes()).hexdigest()
    approved_image = backend["approved_image"]
    errors = backend["Refusal"], subprocess.CalledProcessError
    passed = []

    def sign(receipt):
        output.write_text(json.dumps(receipt))
        run("openssl", "dgst", "-sha256", "-sign", str(private), "-out", str(signature), str(output))

    def verify(**options):
        return approved_image(COMMIT, output, signature, public, key_digest, **options)

    def refuses(name, **options):
        try:
            verify(**options)
        except errors:
            passed.append(name)
        else:
            raise AssertionError(f"accepted {name}")

    receipt, arm64 = receipt_for("approved")
    sign(receipt)
    image = receipt["image"]
    assert verify(reference_only=True) == image
    refuses("missing local image")
    docker("pull", "--platform", "linux/arm64", image)
    refuses("arm64-only local image")
    if not is_containerd:
        # The classic store keeps one image per digest alias and refuses a platform overwrite.
        docker("image", "rm", image)
    docker("pull", "--platform", "linux/amd64", image)
    actual, = json.loads(docker("image", "inspect", image))
    wanted, = json.loads(docker("image", "inspect", "--platform", "linux/amd64", image))
    index_digest = image.split("@", 1)[1]
    runtime_id = receipt["platform_manifest"] if is_containerd else receipt["image_id"]
    assert actual["Id"] == (index_digest if is_containerd else runtime_id), actual["Id"]
    assert wanted["Id"] == runtime_id and wanted["Architecture"] == "amd64"
    if is_containerd:
        result = subprocess.run(["docker", "image", "inspect", receipt["image_id"]], capture_output=True, check=False)
        assert result.returncode != 0, "fixture must reproduce the non-addressable configuration digest"
    assert verify() == image
    passed.append("approved multi-platform OCI image with BuildKit attestation")
    created = docker("create", "--network", "none", "--platform", "linux/amd64", "--pull", "never", image)
    try:
        assert verify(container=created) == image
        passed.append("verified linux/amd64 container creation")
    finally:
        docker("rm", created)
    if is_containerd:
        foreign = docker("create", "--network", "none", "--platform", "linux/arm64", "--pull", "never", image)
        try:
            refuses("arm64 container under the same OCI index", container=foreign)
        finally:
            docker("rm", foreign)

    arm64_config = backend["registry_document"](IMAGE, arm64)["config"]["digest"]
    for field, value, fault in (
        ("image_id", arm64_config, "incorrect configuration digest"),
        ("platform_manifest", arm64, "incorrect platform manifest"),
    ):
        sign(dict(receipt, **{field: value}))
        refuses(fault)
    wrong_revision, _ = receipt_for("wrong-revision")
    docker("pull", "--platform", "linux/amd64", wrong_revision["image"])
    sign(wrong_revision)
    refuses("wrong source revision")
    sign(receipt)
    output.write_bytes(output.read_bytes() + b" ")
    refuses("tampered signed receipt")
    sign(receipt)
    signature.write_bytes(b"invalid")
    refuses("invalid signature")
    print(f"Docker 29.10.1 {store}: {len(passed)} cases passed: {', '.join(passed)}")


if __name__ == "__main__":
    if len(sys.argv) == 1:
        exercise()
    elif sys.argv[1] == "build":
        build_fixtures()
    else:
        test_store(sys.argv[1])
