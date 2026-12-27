#!/usr/bin/env python3
"""Publish and gate CloudPilot console versioned frontend assets.

The console web build references its hashed assets through the
CDN asset prefix ``https://<cdn>/assets/<release>``. If those
objects are missing from the static bucket the login page and
dashboard render without CSS/JavaScript — the Phase 6 CDN
incident. This tool makes publication a mandatory, verifiable
release step:

- ``prepare`` walks ``apps/web/.next/static`` and writes an
  immutable ``console-assets.json`` manifest with SHA-256
  digests for every file.
- ``verify`` re-checks the manifest against the build output.
- ``publish`` uploads every manifest entry to
  ``s3://<static-bucket>/assets/<release>/_next/static/...``
  with ``--if-none-match *`` (immutable, no overwrite) and a
  private publication marker to the build-artifacts bucket.
- ``verify-live`` fetches every published object through the
  CDN and fails if any required asset is unreachable or its
  bytes differ.
- ``gate`` is the release-activation check: it fails closed
  unless the private marker exists AND live CDN verification
  passes. Release tooling must call ``gate`` before serving
  traffic on a new release.

Publication uses the same approved OIDC publisher role and
bucket-owner verification as public-release.py. No secrets
are read from files; credentials come only from the GitHub
OIDC exchange or an explicitly approved operator profile.
"""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from uuid import uuid4

CDN = "https://d2a6s42jlrl91n.cloudfront.net"
STATIC_BUCKET = "cloudpilot-prod-static-assets"
PRIVATE_BUCKET = "cloudpilot-prod-build-artifacts"
REGION = "ap-southeast-2"
MIME_TYPES = {
    ".js": "text/javascript", ".css": "text/css", ".woff": "font/woff",
    ".woff2": "font/woff2", ".ico": "image/x-icon", ".svg": "image/svg+xml",
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".webp": "image/webp", ".avif": "image/avif", ".json": "application/json",
    ".txt": "text/plain", ".map": "application/json",
}
MANIFEST_NAME = "console-assets.json"
MARKER_NAME = "console-assets-publication.json"
MIN_ASSETS = 50  # a real console build has hundreds; refuse near-empty trees
AWS_CALL_TIMEOUT = 120  # seconds per aws CLI invocation
PUT_ATTEMPTS = 3  # bounded retries for transient S3 failures
PUT_BACKOFF_SECONDS = (1, 3)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").digest()


def command(*args, **options):
    # Capture stderr so callers can classify S3 errors (404 vs 403 vs
    # 412 vs throttling) instead of leaking CLI noise into logs, and
    # bound every AWS call so a hung request cannot stall publication.
    options.setdefault("stderr", subprocess.PIPE)
    options.setdefault("timeout", AWS_CALL_TIMEOUT)
    try:
        return subprocess.check_output(args, text=True, **options).strip()
    except subprocess.TimeoutExpired as exc:
        raise subprocess.CalledProcessError(
            124, args, stderr="aws cli timeout") from exc


def error_text(exc):
    """Best-effort stderr text from a failed aws CLI call."""
    text = getattr(exc, "stderr", None) or ""
    if isinstance(text, bytes):
        text = text.decode("utf-8", "replace")
    return text


def release_commit(release):
    match = re.fullmatch(r"([a-f0-9]{40})-[1-9][0-9]*-[1-9][0-9]*", release)
    require(match, "Invalid release ID")
    return match[1]


def walk_static(root):
    """Yield (relative_posix_path, Path) for every publishable
    file under .next/static. Rejects symlinks, dotfiles and
    unexpected suffixes so the manifest is exactly what the
    CDN must serve."""
    require(root.is_dir(), "Missing .next/static directory")
    for path in sorted(root.rglob("*")):
        require(not path.is_symlink(), "Symlink in static asset tree")
        if path.is_dir():
            continue
        name = path.relative_to(root).as_posix()
        require(path.is_file() and path.suffix in MIME_TYPES
                and re.fullmatch(r"[A-Za-z0-9_./-]+", name)
                and not name.startswith("."),
                f"Unexpected static asset {name}")
        yield name, path


def manifest_for(build_dir, release):
    """Build the publication manifest for a console build."""
    release_commit(release)
    build_id = (build_dir / "BUILD_ID").read_text(encoding="ascii").strip()
    require(build_id == release, "Console BUILD_ID does not match release")
    static = build_dir / "static"
    files = []
    for name, path in walk_static(static):
        files.append({"path": name, "sha256": digest(path).hex()})
    require(len(files) >= MIN_ASSETS,
            f"Suspiciously few static assets ({len(files)}); refusing to publish")
    return {
        "format": 1,
        "release": release,
        "asset_prefix": f"{CDN}/assets/{release}",
        "static_root": "static",
        "files": files,
    }


def prepare(build_dir, release, out_dir):
    """Write console-assets.json next to a staging copy is NOT
    done here — the manifest is derived from the build tree and
    stored inside the release payload by the caller. This
    operation prints the manifest JSON for piping."""
    print(json.dumps(manifest_for(Path(build_dir), release), indent=2))


def verify_manifest(manifest_path, build_dir, release):
    content = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
    expected = manifest_for(Path(build_dir), release)
    require(content == expected, "Console asset manifest does not match build output")
    return content


def asset_url(release, name):
    return f"{CDN}/assets/{release}/_next/static/{name}"


def put_object(path, bucket, key, hex_digest, content_type, cache,
               account, credentials):
    expected = base64.b64encode(bytes.fromhex(hex_digest)).decode("ascii")
    result = json.loads(command(
        "aws", "s3api", "put-object", "--region", REGION,
        "--expected-bucket-owner", account,
        "--bucket", bucket, "--key", key, "--body", str(path),
        "--if-none-match", "*", "--checksum-algorithm", "SHA256",
        "--checksum-sha256", expected, "--content-type", content_type,
        "--cache-control", cache, "--output", "json", env=credentials))
    require(result.get("ChecksumSHA256") == expected,
            f"S3 did not confirm checksum for {key}")


def object_state(bucket, key, account, credentials):
    """Classify an object's publication state.

    Returns ``("present", checksum_b64)`` when the object exists —
    ``checksum_b64`` may be None if S3 holds no SHA-256 — or
    ``("absent", None)`` on a definitive 404/NoSuchKey. Returns
    ``("unknown", None)`` on AccessDenied: without ``s3:ListBucket``
    S3 answers 403 (not 404) for missing keys, so a denied HEAD is
    ambiguous and MUST NOT be treated as either absent or verified —
    the caller falls back to the conditional PUT, which is the
    authoritative existence probe. Every other failure (throttling,
    timeout, network) raises so publication fails closed."""
    try:
        value = command(
            "aws", "s3api", "head-object", "--region", REGION,
            "--expected-bucket-owner", account,
            "--bucket", bucket, "--key", key,
            "--checksum-mode", "ENABLED",
            "--query", "ChecksumSHA256", "--output", "text",
            env=credentials)
    except subprocess.CalledProcessError as exc:
        text = error_text(exc)
        if ("404" in text or "NotFound" in text or "NoSuchKey" in text
                or "Not Found" in text):
            return "absent", None
        if "AccessDenied" in text or "403" in text or "Forbidden" in text:
            return "unknown", None
        raise
    value = (value or "").strip()
    return "present", (None if value in ("", "None") else value)


def is_precondition_failed(exc):
    text = error_text(exc)
    return "PreconditionFailed" in text or "412" in text


def is_transient(exc):
    text = error_text(exc)
    return any(token in text for token in (
        "Throttl", "SlowDown", "RequestTimeout", "InternalError",
        "ServiceUnavailable", "RequestLimitExceeded", "Timeout",
        "500", "502", "503", "504"))


def publish_object(path, bucket, key, hex_digest, content_type, cache,
                   account, credentials):
    """Publish one object immutably, head-first.

    - ``present`` + matching SHA-256: skip the PUT entirely (common
      retry case — one API call instead of two).
    - ``present`` + any other content: fail closed.
    - ``absent`` or ``unknown`` (403 without ListBucket is ambiguous):
      issue the conditional PUT (``--if-none-match *``), which is the
      authoritative probe — success means the object was genuinely
      absent; 412 means a concurrent or prior publisher created it,
      so re-read and verify the stored checksum; AccessDenied means
      a real permission failure and fails closed. AccessDenied is
      NEVER treated as verification.
    - Transient failures (throttling/5xx/timeout) retry with bounded
      backoff around the whole probe; permission and checksum
      failures never retry.

    Returns ``"uploaded"`` or ``"verified"`` (already published)."""
    expected = base64.b64encode(bytes.fromhex(hex_digest)).decode("ascii")
    for attempt in range(PUT_ATTEMPTS):
        try:
            state, stored = object_state(bucket, key, account,
                                         credentials)
        except subprocess.CalledProcessError as exc:
            if is_transient(exc) and attempt + 1 < PUT_ATTEMPTS:
                time.sleep(PUT_BACKOFF_SECONDS[
                    min(attempt, len(PUT_BACKOFF_SECONDS) - 1)])
                continue
            raise ValueError(
                f"HeadObject failed for {key}: "
                f"{error_text(exc).strip()[:200]}") from exc
        if state == "present":
            require(stored == expected,
                    f"Existing object checksum mismatch for {key}")
            return "verified"
        try:
            put_object(path, bucket, key, hex_digest, content_type,
                       cache, account, credentials)
            return "uploaded"
        except subprocess.CalledProcessError as exc:
            if is_precondition_failed(exc):
                # Object exists (prior or concurrent publisher): the
                # stored bytes must match before accepting.
                try:
                    state, stored = object_state(bucket, key, account,
                                                 credentials)
                except subprocess.CalledProcessError as head_exc:
                    if (is_transient(head_exc)
                            and attempt + 1 < PUT_ATTEMPTS):
                        time.sleep(PUT_BACKOFF_SECONDS[
                            min(attempt,
                                len(PUT_BACKOFF_SECONDS) - 1)])
                        continue
                    raise ValueError(
                        f"HeadObject after 412 failed for {key}: "
                        f"{error_text(head_exc).strip()[:200]}"
                    ) from head_exc
                require(state == "present" and stored == expected,
                        f"Object exists with unexpected content: {key}")
                return "verified"
            if is_transient(exc) and attempt + 1 < PUT_ATTEMPTS:
                time.sleep(PUT_BACKOFF_SECONDS[
                    min(attempt, len(PUT_BACKOFF_SECONDS) - 1)])
                continue
            raise ValueError(
                f"PutObject failed for {key}: "
                f"{error_text(exc).strip()[:200]}") from exc
    raise ValueError(f"Publish retries exhausted for {key}")


def upload(build_dir, content, account, credentials, workers=8):
    release = content["release"]
    static = Path(build_dir) / "static"
    require(isinstance(workers, int) and 1 <= workers <= 32,
            "workers must be an integer between 1 and 32")
    jobs = []
    for item in content["files"]:
        path = static / item["path"]
        key = f"assets/{release}/_next/static/{item['path']}"
        suffix = Path(item["path"]).suffix
        jobs.append((path, STATIC_BUCKET, key, item["sha256"],
                     MIME_TYPES[suffix],
                     "public,max-age=31536000,immutable"))
    total = len(jobs)
    done = uploaded = verified = 0
    failures = []
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = [pool.submit(publish_object, *job, account, credentials)
                   for job in jobs]
        for future in as_completed(futures):
            done += 1
            try:
                if future.result() == "uploaded":
                    uploaded += 1
                else:
                    verified += 1
            except Exception as exc:  # noqa: BLE001 - collect all failures
                failures.append(f"{type(exc).__name__}: {exc}")
            if done % 25 == 0 or done == total:
                print(f"assets {done}/{total} "
                      f"(uploaded={uploaded} verified={verified})")
    require(not failures,
            f"Publication failed for {len(failures)}/{total} assets: "
            + "; ".join(failures[:5]))
    # Private marker: proof that THIS release's full asset set
    # was published. The activation gate requires it.
    marker = {"format": 1, "release": release,
              "asset_prefix": content["asset_prefix"],
              "files": len(content["files"]),
              "manifest_sha256": marker_digest(content["files"])}
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tmp:
        json.dump(marker, tmp)
        marker_path = tmp.name
    try:
        outcome = publish_object(
            Path(marker_path), PRIVATE_BUCKET,
            f"candidates/{release}/{MARKER_NAME}",
            digest(Path(marker_path)).hex(),
            "application/json", "no-store", account, credentials)
    finally:
        os.unlink(marker_path)
    print(f"marker {outcome}: {len(content['files'])} assets "
          f"({uploaded} uploaded, {verified} already verified)")


def oidc_credentials(release, account, role):
    """Exchange the GitHub OIDC token for temporary AWS
    credentials — same flow as public-release.py."""
    require(os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch" and
            os.environ.get("GITHUB_REF") == "refs/heads/main" and
            os.environ.get("GITHUB_REPOSITORY") == "raziquehasan/CloudPilot" and
            os.environ.get("PUBLISH_PERMISSIONS_VERIFIED") == "true",
            "Publication disabled")
    # The release commit must match either the workflow head commit
    # (normal build-and-publish flow) or the checked-out worktree HEAD
    # (exact-artifact republication of an already-signed candidate,
    # where main has since advanced). The OIDC environment, role and
    # immutable-object constraints are unchanged either way.
    try:
        head = command("git", "rev-parse", "HEAD")
    except (OSError, subprocess.CalledProcessError):
        head = ""
    require((os.environ.get("GITHUB_SHA") == release_commit(release)
             or head == release_commit(release)) and bool(role),
            "Publication run mismatch")
    require(role == f"arn:aws:iam::{account}:role/CloudPilotPublicPublisher",
            "Publisher role or bucket owner is missing or invalid")
    try:
        url = os.environ["ACTIONS_ID_TOKEN_REQUEST_URL"]
        request = Request(url + ("&" if urlsplit(url).query else "?")
                          + "audience=sts.amazonaws.com",
                          headers={"Authorization": "Bearer "
                                   + os.environ["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]})
        with urlopen(request, timeout=10) as response:
            token = json.load(response)["value"]
    except (KeyError, OSError, ValueError):
        raise SystemExit("OIDC token request failed") from None
    with tempfile.TemporaryDirectory() as temp:
        token_file = Path(temp) / "oidc-token"
        token_file.write_text(token, encoding="ascii")
        base = {"PATH": os.environ["PATH"],
                "AWS_CONFIG_FILE": f"{temp}/config",
                "AWS_SHARED_CREDENTIALS_FILE": f"{temp}/credentials",
                "AWS_EC2_METADATA_DISABLED": "true", "AWS_PAGER": "",
                "AWS_MAX_ATTEMPTS": "3"}
        try:
            temporary = json.loads(command(
                "aws", "sts", "assume-role-with-web-identity",
                "--region", REGION, "--role-arn", role,
                "--role-session-name",
                f"cloudpilot-console-assets-{uuid4().hex[:8]}",
                "--duration-seconds", "3600",
                "--web-identity-token", f"file://{token_file}",
                "--no-sign-request", "--output", "json",
                env=base, stderr=subprocess.DEVNULL))["Credentials"]
        except (subprocess.CalledProcessError, OSError, KeyError, ValueError):
            raise SystemExit("STS role assumption failed") from None
    creds = dict(base)
    creds.update(AWS_ACCESS_KEY_ID=temporary["AccessKeyId"],
                 AWS_SECRET_ACCESS_KEY=temporary["SecretAccessKey"],
                 AWS_SESSION_TOKEN=temporary["SessionToken"])
    return creds


def publish(build_dir, release, account, role, workers=8):
    """CI path: OIDC publisher role, verified bucket owner."""
    content = manifest_for(Path(build_dir), release)
    credentials = oidc_credentials(release, account, role)
    try:
        actual = command("aws", "sts", "get-caller-identity",
                         "--region", REGION, "--query", "Account",
                         "--output", "text", env=credentials)
        require(actual == account,
                "Publisher account does not match verified bucket owner")
        upload(build_dir, content, account, credentials, workers)
    except (subprocess.CalledProcessError, OSError, ValueError):
        raise SystemExit("Console asset publication failed") from None
    print(f"Published {len(content['files'])} console assets for {release}")


def publish_operator(build_dir, release, profile, account, workers=8):
    """Owner-run path with an approved temporary profile."""
    require(bool(profile) and re.fullmatch(r"[0-9]{12}", account or ""),
            "Use an approved temporary profile and the verified bucket owner")
    content = manifest_for(Path(build_dir), release)
    credentials = {k: v for k, v in os.environ.items()
                   if not k.upper().startswith("AWS_")}
    credentials.update(AWS_PROFILE=profile, AWS_PAGER="",
                       AWS_EC2_METADATA_DISABLED="true")
    actual = command("aws", "sts", "get-caller-identity",
                     "--region", REGION, "--query", "Account",
                     "--output", "text", env=credentials)
    require(actual == account,
            "Temporary profile account does not match the verified bucket owner")
    upload(build_dir, content, account, credentials, workers)
    print(f"Published {len(content['files'])} console assets for {release}")


def fetch_asset(release, item):
    """Fetch one asset through the CDN and verify status and
    body digest. Returns None on success, an error string on
    failure."""
    url = asset_url(release, item["path"])
    try:
        with urlopen(Request(url), timeout=30) as response:
            require(response.status == 200, f"HTTP {response.status}")
            body = response.read()
        actual = hashlib.sha256(body).hexdigest()
        if actual != item["sha256"]:
            return f"checksum mismatch for {item['path']}"
        return None
    except Exception as error:  # noqa: BLE001 - report, don't leak internals
        return f"{item['path']}: {type(error).__name__}"


def verify_live(release, manifest_path=None, build_dir=None, limit=None):
    """Verify every manifest asset is reachable via the CDN with
    matching bytes. Used both post-publish and by the release
    gate. ``limit`` bounds workers for tests."""
    if manifest_path:
        content = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
        require(content.get("release") == release, "Manifest release mismatch")
        files = content["files"]
    else:
        require(build_dir, "verify-live requires --manifest or --build")
        files = manifest_for(Path(build_dir), release)["files"]
    require(files, "Empty asset manifest")
    workers = limit or min(16, len(files))
    failures = []
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for result in pool.map(lambda i: fetch_asset(release, i), files):
            if result:
                failures.append(result)
    require(not failures,
            f"CDN verification failed for {len(failures)}/{len(files)} assets: "
            + "; ".join(failures[:5]))
    print(f"CDN verified {len(files)} assets for {release}")


def marker_digest(files):
    """Canonical digest bound into the private publication
    marker — must match upload() exactly."""
    return hashlib.sha256(
        json.dumps(files, sort_keys=True).encode()).hexdigest()


def gate(release, account, manifest_path, credentials_env=None):
    """Release-activation gate. Fails closed unless ALL of:

    1. The private publication marker exists for this release.
    2. The marker's bound manifest digest matches the manifest
       being activated (no partial or foreign publication).
    3. Every manifest asset verifies live through the CDN with
       matching SHA-256 bytes.

    This is the single enforcement point signed release
    activation must call; documenting separate steps is not
    sufficient.
    """
    require(manifest_path, "gate requires the console-assets manifest")
    content = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
    require(content.get("release") == release, "Manifest release mismatch")
    require(content.get("files"), "Empty asset manifest")
    creds = credentials_env
    if creds is None:
        creds = {k: v for k, v in os.environ.items()
                 if not k.upper().startswith("AWS_")}
    with tempfile.NamedTemporaryFile(suffix=".json", delete=False) as tmp:
        marker_local = Path(tmp.name)
    try:
        command(
            "aws", "s3api", "get-object", "--region", REGION,
            "--expected-bucket-owner", account,
            "--bucket", PRIVATE_BUCKET,
            "--key", f"candidates/{release}/{MARKER_NAME}",
            str(marker_local), env=creds)
        marker = json.loads(marker_local.read_text(encoding="utf-8"))
    except (OSError, ValueError, subprocess.CalledProcessError):
        raise SystemExit(
            "Console asset publication marker missing or unreadable") from None
    finally:
        marker_local.unlink(missing_ok=True)
    require(marker.get("release") == release
            and marker.get("manifest_sha256") == marker_digest(content["files"]),
            "Publication marker does not match the activation manifest")
    # Live CDN gate: every required asset must be reachable
    # with byte-identical content before activation proceeds.
    verify_live(release, manifest_path=manifest_path)
    print(f"Console CDN asset gate PASSED for {release} "
          f"({len(content['files'])} assets)")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=(
        "manifest", "verify-manifest", "publish", "publish-operator",
        "verify-live", "gate"))
    parser.add_argument("release")
    parser.add_argument("path", type=Path, nargs="?",
                        help="build dir (.next) or manifest path")
    parser.add_argument("--profile")
    parser.add_argument("--account")
    parser.add_argument("--role")
    parser.add_argument("--limit", type=int)
    parser.add_argument("--workers", type=int, default=8,
                        help="bounded publish concurrency (1-32, default 8)")
    args = parser.parse_args()
    release_commit(args.release)

    if args.operation == "manifest":
        require(args.path, "manifest requires the .next build dir")
        prepare(args.path, args.release, None)
    elif args.operation == "verify-manifest":
        require(args.path, "verify-manifest requires manifest path")
        # path = manifest; build dir taken from env or sibling
        build_dir = Path(os.environ.get("CONSOLE_BUILD_DIR", "apps/web/.next"))
        verify_manifest(args.path, build_dir, args.release)
        print("Console asset manifest verified")
    elif args.operation == "publish":
        require(args.path and args.account and args.role,
                "publish requires build dir, --account and --role")
        publish(args.path, args.release, args.account, args.role,
                args.workers)
    elif args.operation == "publish-operator":
        require(args.path, "publish-operator requires build dir")
        publish_operator(args.path, args.release, args.profile,
                         args.account, args.workers)
    elif args.operation == "verify-live":
        if args.path and args.path.suffix == ".json":
            verify_live(args.release, manifest_path=args.path, limit=args.limit)
        else:
            require(args.path, "verify-live requires manifest or build dir")
            verify_live(args.release, build_dir=args.path, limit=args.limit)
    elif args.operation == "gate":
        require(args.account and args.path,
                "gate requires --account and the manifest path")
        gate(args.release, args.account, args.path)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        raise SystemExit(str(error) if type(error) is ValueError
                         else "Console asset operation failed") from None
