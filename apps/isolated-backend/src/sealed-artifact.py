"""CloudPilot sealed artifact snapshot.

RECONSTRUCTED implementation — this helper was imported by
the EC2-verified verified-artifact-stream.py
(`BASE / "sealed-artifact.py"`) but was not included in the
transferred source evidence. The contract below is derived
exactly from that verified caller and from the
`--sealed-fd` consumer contract in the verified
verify-image-archive.py:

  with sealed_artifact(path, max_size=None) as artifact:
      artifact["fd"]      -> int file descriptor
      artifact["size"]    -> int byte count
      artifact["sha256"]  -> lowercase hex digest (no prefix)

Security properties reconstructed from the callers:

  * The artifact is copied into a memfd so the bytes that
    are verified and streamed are an immutable snapshot —
    the original path cannot be swapped or truncated
    between verification and upload (TOCTOU closure).
  * The memfd is sealed with F_SEAL_WRITE | F_SEAL_GROW |
    F_SEAL_SHRINK | F_SEAL_SEAL, which the verifier's
    --sealed-fd mode requires (ARCHIVE_NOT_IMMUTABLE).
  * The source is opened O_RDONLY | O_NOFOLLOW | O_NONBLOCK
    and must be a regular file within the size bound.
  * sha256 is computed over the snapshotted bytes; the
    streaming caller re-checks the digest of everything it
    writes to the daemon.
"""

import contextlib
import fcntl
import hashlib
import os
import stat

CHUNK = 1024 * 1024

REQUIRED_SEALS = (
    fcntl.F_SEAL_WRITE
    | fcntl.F_SEAL_GROW
    | fcntl.F_SEAL_SHRINK
    | fcntl.F_SEAL_SEAL
)


@contextlib.contextmanager
def sealed_artifact(path, max_size=None):
    fd = None
    try:
        source = os.open(
            path,
            os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
        )
        try:
            info = os.fstat(source)
            if not stat.S_ISREG(info.st_mode):
                raise ValueError("NOT_REGULAR_FILE")
            if info.st_size <= 0:
                raise ValueError("INVALID_FILE_SIZE")
            if max_size is not None and info.st_size > max_size:
                raise ValueError("INVALID_FILE_SIZE")

            fd = os.memfd_create(
                "cloudpilot-artifact",
                os.MFD_ALLOW_SEALING,
            )

            hasher = hashlib.sha256()
            remaining = info.st_size
            offset = 0
            while remaining > 0:
                chunk = os.pread(
                    source,
                    min(CHUNK, remaining),
                    offset,
                )
                if not chunk:
                    raise ValueError("UNEXPECTED_ARTIFACT_EOF")
                view = memoryview(chunk)
                written = 0
                while written < len(view):
                    written += os.write(fd, view[written:])
                hasher.update(chunk)
                offset += len(chunk)
                remaining -= len(chunk)

            # Seal before any reader can observe the fd.
            fcntl.fcntl(fd, fcntl.F_ADD_SEALS, REQUIRED_SEALS)
            seals = fcntl.fcntl(fd, fcntl.F_GET_SEALS)
            if seals & REQUIRED_SEALS != REQUIRED_SEALS:
                raise ValueError("ARTIFACT_NOT_IMMUTABLE")

            yield {
                "fd": fd,
                "size": info.st_size,
                "sha256": hasher.hexdigest(),
            }
        finally:
            os.close(source)
    finally:
        if fd is not None:
            os.close(fd)
