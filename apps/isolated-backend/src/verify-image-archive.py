import gzip
import fcntl
import hashlib
import json
import os
import re
import stat
import sys
import tarfile

MAX_ARCHIVE = 1024 * 1024 * 1024
MAX_JSON = 4 * 1024 * 1024
MAX_ENTRIES = 512
MAX_LAYERS = 128
MAX_LAYER_UNCOMPRESSED = 1024 * 1024 * 1024
MAX_TOTAL_UNCOMPRESSED = 2 * 1024 * 1024 * 1024

DIGEST = re.compile(r"sha256:[a-f0-9]{64}")

# Same reference grammar the TypeScript layers enforce
# (buildkit-args / artifact-importer IMAGE_TAG_PATTERN).
IMAGE_TAG = re.compile(
    r"[a-z0-9][a-z0-9._/-]*:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}"
)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def canonical_image_name(tag):
    """Canonical docker.io normalization of an image
    reference, mirroring distribution/reference rules:

      * no '/'            -> docker.io/library/<repo>:<tag>
      * first component with '.' or 'localhost'
                          -> explicit registry, kept as-is
      * otherwise         -> docker.io/<repo>:<tag>
      * single-component repo under docker.io
                          -> docker.io/library/<repo>:<tag>

    Rejects anything outside the contract grammar — no
    suffix matching, no permissive comparison.
    """
    require(
        isinstance(tag, str)
        and 0 < len(tag) <= 255
        and IMAGE_TAG.fullmatch(tag) is not None,
        "INVALID_IMAGE_TAG",
    )

    repository, _, tag_part = tag.rpartition(":")
    parts = repository.split("/")
    first = parts[0]

    if "." in first or first == "localhost":
        domain = first
        repo_parts = parts[1:]
    else:
        domain = "docker.io"
        repo_parts = parts

    if domain == "docker.io" and len(repo_parts) == 1:
        repo_parts = ["library"] + repo_parts

    return "/".join([domain] + repo_parts) + ":" + tag_part

def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "DUPLICATE_JSON_KEY")
        result[key] = value
    return result

def parse_json(data):
    return json.loads(data, object_pairs_hook=unique_object)

def open_regular(path, limit):
    fd = os.open(
        path,
        os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    )
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode), "NOT_REGULAR_FILE")
        require(0 < info.st_size <= limit, "INVALID_FILE_SIZE")
        return os.fdopen(fd, "rb")
    except Exception:
        os.close(fd)
        raise

def open_archive(archive, limit):
    if type(archive) is not int:
        return open_regular(archive, limit)

    required_seals = (
        fcntl.F_SEAL_WRITE |
        fcntl.F_SEAL_GROW |
        fcntl.F_SEAL_SHRINK |
        fcntl.F_SEAL_SEAL
    )

    fd = os.dup(archive)

    try:
        info = os.fstat(fd)

        require(
            stat.S_ISREG(info.st_mode),
            "NOT_REGULAR_FILE"
        )

        require(
            0 < info.st_size <= limit,
            "INVALID_FILE_SIZE"
        )

        seals = fcntl.fcntl(
            fd,
            fcntl.F_GET_SEALS
        )

        require(
            seals & required_seals == required_seals,
            "ARCHIVE_NOT_IMMUTABLE"
        )

        stream = os.fdopen(fd, "rb")

    except Exception:
        os.close(fd)
        raise

    try:
        stream.seek(0)
        return stream
    except Exception:
        stream.close()
        raise


def blob_path(digest):
    require(
        isinstance(digest, str) and DIGEST.fullmatch(digest),
        "INVALID_DIGEST"
    )
    return "blobs/sha256/" + digest[7:]

def verify(archive, metadata_path, tag):
    with open_regular(metadata_path, MAX_JSON) as stream:
        metadata = parse_json(stream.read(MAX_JSON + 1))

    manifest_digest = metadata["containerimage.digest"]
    config_digest = metadata["containerimage.config.digest"]
    descriptor = metadata["containerimage.descriptor"]

    require(descriptor["digest"] == manifest_digest,
            "METADATA_MANIFEST_MISMATCH")

    require(metadata["image.name"] == canonical_image_name(tag),
            "UNEXPECTED_METADATA_TAG")

    manifest_path = blob_path(manifest_digest)
    config_path = blob_path(config_digest)

    with open_archive(archive, MAX_ARCHIVE) as source:
        with tarfile.open(fileobj=source, mode="r:") as tar:
            entries = {}
            seen = set()

            for member in tar:
                require(len(seen) < MAX_ENTRIES,
                        "TOO_MANY_ARCHIVE_ENTRIES")

                name = member.name

                require(name not in seen,
                        "DUPLICATE_ARCHIVE_ENTRY")

                seen.add(name)

                if member.isdir():
                    require(name in {"blobs", "blobs/sha256"},
                            "UNEXPECTED_DIRECTORY")
                    continue

                require(member.isfile() and not member.issparse(),
                        "UNSAFE_ARCHIVE_ENTRY")

                require(
                    name in {"index.json", "manifest.json", "oci-layout"}
                    or re.fullmatch(r"blobs/sha256/[a-f0-9]{64}", name),
                    "UNEXPECTED_ARCHIVE_PATH"
                )

                entries[name] = member

            def read_json(name):
                require(name in entries, "MISSING_JSON_ENTRY")

                member = entries[name]

                require(member.size <= MAX_JSON,
                        "OVERSIZED_JSON_ENTRY")

                with tar.extractfile(member) as stream:
                    return parse_json(stream.read(MAX_JSON + 1))

            def verify_blob(digest, size):
                name = blob_path(digest)

                require(name in entries, "MISSING_BLOB")
                require(type(size) is int and size >= 0,
                        "INVALID_BLOB_SIZE")

                member = entries[name]

                require(member.size == size,
                        "BLOB_SIZE_MISMATCH")

                hasher = hashlib.sha256()

                with tar.extractfile(member) as stream:
                    while True:
                        chunk = stream.read(1024 * 1024)

                        if not chunk:
                            break

                        hasher.update(chunk)

                require(
                    "sha256:" + hasher.hexdigest() == digest,
                    "BLOB_DIGEST_MISMATCH"
                )

                return name

            verify_blob(manifest_digest, descriptor["size"])

            manifest = read_json(manifest_path)

            require(manifest["schemaVersion"] == 2,
                    "INVALID_MANIFEST_VERSION")

            require(
                manifest["mediaType"] ==
                "application/vnd.oci.image.manifest.v1+json",
                "UNSUPPORTED_MANIFEST_TYPE"
            )

            require(manifest["config"]["digest"] == config_digest,
                    "CONFIG_REFERENCE_MISMATCH")

            verify_blob(config_digest, manifest["config"]["size"])

            config = read_json(config_path)

            require(config["os"] == "linux",
                    "UNSUPPORTED_OS")

            require(config["architecture"] == "amd64",
                    "UNSUPPORTED_ARCHITECTURE")

            layers = manifest["layers"]

            require(isinstance(layers, list)
                    and len(layers) <= MAX_LAYERS,
                    "INVALID_LAYER_COUNT")

            rootfs = config["rootfs"]

            require(rootfs["type"] == "layers",
                    "INVALID_ROOTFS_TYPE")

            diff_ids = rootfs["diff_ids"]

            require(isinstance(diff_ids, list)
                    and len(diff_ids) == len(layers),
                    "DIFF_ID_COUNT_MISMATCH")

            layer_paths = []
            total_uncompressed = 0

            for position, layer in enumerate(layers):
                name = verify_blob(
                    layer["digest"], layer["size"]
                )

                layer_paths.append(name)

                expected_diff_id = diff_ids[position]

                require(
                    isinstance(expected_diff_id, str)
                    and DIGEST.fullmatch(expected_diff_id),
                    "INVALID_DIFF_ID"
                )

                media_type = layer["mediaType"]

                require(
                    media_type in {
                        "application/vnd.oci.image.layer.v1.tar+gzip",
                        "application/vnd.oci.image.layer.v1.tar"
                    },
                    "UNSUPPORTED_LAYER_COMPRESSION"
                )

                hasher = hashlib.sha256()
                layer_bytes = 0

                def consume(stream):
                    nonlocal layer_bytes
                    nonlocal total_uncompressed

                    while True:
                        chunk = stream.read(1024 * 1024)

                        if not chunk:
                            break

                        layer_bytes += len(chunk)
                        total_uncompressed += len(chunk)

                        require(
                            layer_bytes <= MAX_LAYER_UNCOMPRESSED,
                            "LAYER_DECOMPRESSION_LIMIT"
                        )

                        require(
                            total_uncompressed <= MAX_TOTAL_UNCOMPRESSED,
                            "TOTAL_DECOMPRESSION_LIMIT"
                        )

                        hasher.update(chunk)

                with tar.extractfile(entries[name]) as raw:
                    if media_type.endswith("+gzip"):
                        with gzip.GzipFile(
                            fileobj=raw, mode="rb"
                        ) as decoded:
                            consume(decoded)
                    else:
                        consume(raw)

                require(
                    "sha256:" + hasher.hexdigest()
                    == expected_diff_id,
                    "LAYER_DIFF_ID_MISMATCH"
                )

            index = read_json("index.json")

            require(index["schemaVersion"] == 2,
                    "INVALID_INDEX_VERSION")

            require(len(index["manifests"]) == 1,
                    "UNEXPECTED_MANIFEST_COUNT")

            ref = index["manifests"][0]

            require(ref["digest"] == manifest_digest,
                    "INDEX_DIGEST_MISMATCH")

            require(ref["size"] == descriptor["size"],
                    "INDEX_SIZE_MISMATCH")

            require(ref["platform"]["os"] == "linux"
                    and ref["platform"]["architecture"] == "amd64",
                    "INDEX_PLATFORM_MISMATCH")

            require(
                ref["annotations"]["io.containerd.image.name"]
                == metadata["image.name"],
                "INDEX_TAG_MISMATCH"
            )

            docker_manifest = read_json("manifest.json")

            require(len(docker_manifest) == 1,
                    "UNEXPECTED_DOCKER_MANIFEST_COUNT")

            item = docker_manifest[0]

            require(item["RepoTags"] == [tag],
                    "UNEXPECTED_IMPORT_TAG")

            require(item["Config"] == config_path,
                    "IMPORT_CONFIG_MISMATCH")

            require(item["Layers"] == layer_paths,
                    "IMPORT_LAYER_MISMATCH")

            require(
                read_json("oci-layout") ==
                {"imageLayoutVersion": "1.0.0"},
                "INVALID_OCI_LAYOUT"
            )

            expected = {
                "index.json",
                "manifest.json",
                "oci-layout",
                manifest_path,
                config_path,
                *layer_paths
            }

            require(set(entries) == expected,
                    "UNEXPECTED_ARCHIVE_CONTENT")

    return {
        "verified": True,
        "manifestDigest": manifest_digest,
        "configDigest": config_digest,
        "layers": len(layers),
        "uncompressedBytes": total_uncompressed,
        "diffIdsVerified": True,
        "imageTag": tag
    }

if __name__ == "__main__":
    try:
        if len(sys.argv) == 5 and sys.argv[1] == "--sealed-fd":
            require(
                sys.argv[2].isascii()
                and sys.argv[2].isdigit(),
                "INVALID_ARCHIVE_DESCRIPTOR"
            )

            fd = int(sys.argv[2])

            require(
                3 <= fd <= 1048576,
                "INVALID_ARCHIVE_DESCRIPTOR"
            )

            result = verify(
                fd,
                sys.argv[3],
                sys.argv[4]
            )
        else:
            require(
                len(sys.argv) == 4,
                "INVALID_ARGUMENTS"
            )

            result = verify(*sys.argv[1:])
        print(json.dumps(result))
    except Exception as error:
        print(
            "ARCHIVE_VERIFICATION_FAILED: " + str(error),
            file=sys.stderr
        )
        sys.exit(1)
