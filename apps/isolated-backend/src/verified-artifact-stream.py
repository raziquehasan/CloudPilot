import os
import sys
import json
import hashlib
import tempfile
import subprocess
import importlib.util

from pathlib import Path

BASE = Path(__file__).resolve().parent

spec = importlib.util.spec_from_file_location(
    "sealed_artifact",
    BASE / "sealed-artifact.py"
)

module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

MAX_METADATA = 64 * 1024
CHUNK_SIZE = 64 * 1024


def main():
    if len(sys.argv) != 4:
        raise ValueError("INVALID_ARGUMENTS")

    archive, metadata, tag = sys.argv[1:]

    with module.sealed_artifact(
        metadata,
        MAX_METADATA
    ) as sealed_metadata:

        with module.sealed_artifact(
            archive
        ) as artifact:

            metadata_bytes = os.pread(
                sealed_metadata["fd"],
                sealed_metadata["size"],
                0
            )

            if len(metadata_bytes) != sealed_metadata["size"]:
                raise ValueError("METADATA_READ_FAILED")

            with tempfile.TemporaryDirectory(
                prefix="cp-verified-metadata-"
            ) as directory:

                metadata_path = os.path.join(
                    directory,
                    "metadata.json"
                )

                with open(
                    metadata_path,
                    "xb"
                ) as stream:
                    stream.write(metadata_bytes)

                os.chmod(metadata_path, 0o400)

                result = subprocess.run(
                    [
                        sys.executable,
                        "-I",
                        "-B",
                        str(BASE / "verify-image-archive.py"),
                        "--sealed-fd",
                        str(artifact["fd"]),
                        metadata_path,
                        tag
                    ],
                    pass_fds=(artifact["fd"],),
                    capture_output=True,
                    timeout=60,
                    check=True
                )

            verified = json.loads(result.stdout)

            if (
                verified.get("verified") is not True
                or verified.get("diffIdsVerified") is not True
                or verified.get("imageTag") != tag
            ):
                raise ValueError(
                    "ARTIFACT_VERIFICATION_FAILED"
                )

            # Control information is separate from
            # the binary archive stream.
            print(
                json.dumps({
                    "type": "verified",
                    "size": artifact["size"],
                    "sha256": artifact["sha256"],
                    "metadata": verified
                }),
                file=sys.stderr,
                flush=True
            )

            offset = 0
            digest = hashlib.sha256()

            while offset < artifact["size"]:
                chunk = os.pread(
                    artifact["fd"],
                    min(
                        CHUNK_SIZE,
                        artifact["size"] - offset
                    ),
                    offset
                )

                if not chunk:
                    raise ValueError(
                        "UNEXPECTED_ARTIFACT_EOF"
                    )

                sys.stdout.buffer.write(chunk)

                digest.update(chunk)
                offset += len(chunk)

            sys.stdout.buffer.flush()

            if digest.hexdigest() != artifact["sha256"]:
                raise ValueError(
                    "ARTIFACT_DIGEST_MISMATCH"
                )


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(
            json.dumps({
                "type": "error",
                "code": type(error).__name__
            }),
            file=sys.stderr,
            flush=True
        )
        sys.exit(1)
