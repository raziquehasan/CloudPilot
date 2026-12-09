import os
import stat
import fcntl
import hashlib

from contextlib import contextmanager

CHUNK_SIZE = 64 * 1024

# Conservative candidate limit for current host.
MAX_SEALED_BYTES = 128 * 1024 * 1024

REQUIRED_SEALS = (
    fcntl.F_SEAL_WRITE |
    fcntl.F_SEAL_GROW |
    fcntl.F_SEAL_SHRINK |
    fcntl.F_SEAL_SEAL
)


@contextmanager
def sealed_artifact(
    path,
    max_bytes=MAX_SEALED_BYTES
):
    if not os.path.isabs(path):
        raise ValueError("INVALID_ARTIFACT_PATH")

    if (
        type(max_bytes) is not int
        or not 0 < max_bytes <= MAX_SEALED_BYTES
    ):
        raise ValueError("INVALID_ARTIFACT_LIMIT")

    source = os.open(
        path,
        os.O_RDONLY |
        os.O_NOFOLLOW |
        os.O_NONBLOCK |
        os.O_CLOEXEC
    )

    fd = None

    try:
        before = os.fstat(source)

        if not stat.S_ISREG(before.st_mode):
            raise ValueError("NOT_REGULAR_FILE")

        if not 0 < before.st_size <= max_bytes:
            raise ValueError("INVALID_ARTIFACT_SIZE")

        fd = os.memfd_create(
            "cloudpilot-verified-artifact",
            os.MFD_CLOEXEC |
            os.MFD_ALLOW_SEALING
        )

        total = 0
        digest = hashlib.sha256()

        while total < before.st_size:
            chunk = os.read(
                source,
                min(
                    CHUNK_SIZE,
                    before.st_size - total
                )
            )

            if not chunk:
                raise ValueError(
                    "UNEXPECTED_ARTIFACT_EOF"
                )

            total += len(chunk)

            if total > max_bytes:
                raise ValueError(
                    "ARTIFACT_LIMIT_EXCEEDED"
                )

            digest.update(chunk)

            view = memoryview(chunk)

            while view:
                written = os.write(fd, view)

                if written <= 0:
                    raise OSError(
                        "ARTIFACT_WRITE_FAILED"
                    )

                view = view[written:]

        if os.read(source, 1):
            raise ValueError("ARTIFACT_GREW")

        after = os.fstat(source)

        def identity(info):
            return (
                info.st_dev,
                info.st_ino,
                info.st_size,
                info.st_mtime_ns,
                info.st_ctime_ns
            )

        if identity(before) != identity(after):
            raise ValueError("ARTIFACT_CHANGED")

        fcntl.fcntl(
            fd,
            fcntl.F_ADD_SEALS,
            REQUIRED_SEALS
        )

        actual = fcntl.fcntl(
            fd,
            fcntl.F_GET_SEALS
        )

        if actual & REQUIRED_SEALS != REQUIRED_SEALS:
            raise ValueError("ARTIFACT_SEAL_FAILED")

        if os.fstat(fd).st_size != total:
            raise ValueError("ARTIFACT_SIZE_MISMATCH")

        os.lseek(fd, 0, os.SEEK_SET)

        yield {
            "fd": fd,
            "size": total,
            "sha256": digest.hexdigest()
        }

    finally:
        if fd is not None:
            os.close(fd)

        os.close(source)
