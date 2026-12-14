#!/usr/bin/env python3
"""Prepare, verify and publish a static CloudPilot landing release."""
import argparse
import base64
import hashlib
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from uuid import uuid4

ORIGIN = "https://getcloudpilot.in"
CDN = "https://d2a6s42jlrl91n.cloudfront.net"
STATIC_BUCKET = "cloudpilot-prod-static-assets"
PRIVATE_BUCKET = "cloudpilot-prod-build-artifacts"
REGION = "ap-southeast-2"
LANDING_FILES = {"index.html", "favicon.svg", "favicon.ico", "access.html", "landing-headers.conf"}
RETIRED_NOTICE = "account access is currently restricted."
MIME_TYPES = {
    ".js": "text/javascript", ".css": "text/css", ".woff": "font/woff",
    ".woff2": "font/woff2", ".ico": "image/x-icon", ".svg": "image/svg+xml",
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".webp": "image/webp", ".avif": "image/avif",
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").digest()


class LandingDocument(HTMLParser):
    def __init__(self):
        super().__init__()
        self.resources = set()
        self.hashes = set()
        self.inline_script = None
        self.text = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "script":
            if attrs.get("src"):
                self.resources.add(attrs["src"])
            else:
                self.inline_script = []
        if tag == "link" and attrs.get("rel") in {"preload", "stylesheet", "icon", "modulepreload"}:
            self.resources.add(attrs["href"])

    def handle_data(self, data):
        if self.inline_script is not None:
            self.inline_script.append(data)
        else:
            self.text.append(data)

    def handle_endtag(self, tag):
        if tag == "script" and self.inline_script is not None:
            content = "".join(self.inline_script).encode("utf-8")
            encoded = base64.b64encode(hashlib.sha256(content).digest()).decode("ascii")
            self.hashes.add(f"'sha256-{encoded}'")
            self.inline_script = None


def command(*args, **options):
    return subprocess.check_output(args, text=True, **options).strip()


def walk_static(root):
    for path in sorted(root.rglob("*")):
        require(not path.is_symlink(), "Symlink in the static asset tree")
        if path.is_dir() or path.suffix == ".map":
            continue
        name = path.relative_to(root).as_posix()
        require(path.is_file() and path.suffix in MIME_TYPES and re.fullmatch(r"[A-Za-z0-9_./-]+", name),
                f"Unexpected static asset {name}")
        yield name, path


def publication(directory, release):
    files = []
    for name, path in walk_static(directory / "static"):
        files.append({"path": f"static/{name}", "sha256": digest(path).hex()})
    require(files, "Missing Next.js static assets")
    archive = "landing.tar.gz"
    files.append({"path": archive, "sha256": digest(directory / archive).hex()})
    return {"format": 1, "release": release, "commit": release.split("-")[0],
            "asset_prefix": f"{CDN}/assets/{release}", "api_origin": ORIGIN,
            "scope": "landing-only", "files": files}


def landing_policy(index, assets, release):
    prefix = f"{CDN}/assets/{release}/_next/static/"
    landing = LandingDocument()
    landing.feed(index)
    require(all(RETIRED_NOTICE not in " ".join(text.casefold().split())
                for text in (index, " ".join(landing.text))),
            "Landing contains the retired account restriction notice")
    referenced = {url for url in landing.resources if url.startswith(prefix)}
    require(referenced and all(url.removeprefix(prefix) in assets for url in referenced),
            "Landing references missing versioned assets")
    icons = {"/favicon.svg", "/favicon.ico"}
    require(all(url.startswith("/") and not url.startswith("//") and urlsplit(url).path in icons
                for url in landing.resources - referenced), "Landing references unapproved resources")
    require(landing.hashes, "Missing inline script hashes for the landing")
    policy = (f"default-src 'none'; script-src {CDN} {' '.join(sorted(landing.hashes))}; "
              f"style-src {CDN} 'unsafe-inline'; img-src 'self' {CDN} data:; font-src {CDN}; "
              "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
    return f'add_header Content-Security-Policy "{policy}" always;'


def verify_live_homepage(index, policy):
    homepage = f"{ORIGIN}/"
    requests = (Request(homepage),
                Request(f"{homepage}?landing-verification={uuid4().hex}", headers={"Cache-Control": "no-cache"}))
    for request in requests:
        with urlopen(request, timeout=15) as response:
            require(response.status == 200 and response.geturl() == request.full_url,
                    "Public homepage did not return the requested landing directly")
            require(response.read(len(index) + 1) == index,
                    "Live homepage HTML differs from the verified landing archive")
            actual_policy = response.headers.get("Content-Security-Policy")
            require(f'add_header Content-Security-Policy "{actual_policy}" always;' == policy,
                    "Live homepage CSP does not match the verified landing archive")


def verify(directory, release, *, live=False):
    marker = directory / "publication.json"
    content = json.loads(marker.read_text(encoding="utf-8"))
    require(content == publication(directory, release), "Publication content failed checksum verification")
    require(set(p.name for p in directory.iterdir()) == {"static", "landing.tar.gz", "publication.json"},
            "Unexpected release file")
    with tarfile.open(directory / "landing.tar.gz", "r:gz") as archive:
        members = archive.getmembers()
        require(len(members) == len(LANDING_FILES) and {member.name for member in members} == LANDING_FILES
                and all(member.isfile() for member in members), "Unexpected landing archive member")
        index = archive.extractfile("index.html").read()
        policy = landing_policy(index.decode("utf-8"), dict(walk_static(directory / "static")), release)
        headers = archive.extractfile("landing-headers.conf").read().decode("utf-8").splitlines()
        require([line for line in headers if "Content-Security-Policy" in line] == [policy],
                "Landing CSP does not match the archived HTML")
    if live:
        verify_live_homepage(index, policy)
    return content


def prepare(directory, release):
    require(command("git", "rev-parse", "HEAD") == release.split("-")[0], "Release commit mismatch")
    require(not command("git", "status", "--porcelain"), "Candidate requires a clean checkout")
    for root in (Path.cwd(), Path("apps/web"), Path("apps/api"), Path("apps/worker")):
        require(not any(p.name != ".env.example" for p in root.glob(".env*")), "Unexpected dotenv input")
    build = Path("apps/web/.next")
    require((build / "BUILD_ID").read_text().strip() == release, "Build ID mismatch")
    assets = dict(walk_static(build / "static"))
    require(any(ORIGIN.encode() in p.read_bytes() for p in assets.values() if p.suffix == ".js"),
            "Production API origin missing from browser build")
    require(any(b"__Host-cloudpilot_csrf" in p.read_bytes() for p in assets.values() if p.suffix == ".js"),
            "Production CSRF cookie missing from browser build")
    index = (build / "server/app/index.html").read_text(encoding="utf-8")
    policy = landing_policy(index, assets, release)

    require(not directory.exists() and not directory.is_relative_to(Path.cwd()), "Use a new output path outside the checkout")
    directory.mkdir(parents=True)
    for name, asset in assets.items():
        target = directory / "static" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(asset, target)

    templates = Path("infrastructure/nginx")
    with tempfile.TemporaryDirectory() as temp:
        edge = Path(temp)
        (edge / "index.html").write_text(index, encoding="utf-8", newline="\n")
        shutil.copyfile("apps/web/public/favicon.svg", edge / "favicon.svg")
        shutil.copyfile("apps/web/app/favicon.ico", edge / "favicon.ico")
        shutil.copyfile(templates / "access.html", edge / "access.html")
        headers = (templates / "landing-headers.conf").read_text(encoding="utf-8")
        (edge / "landing-headers.conf").write_text(
            f"{headers}{policy}\n", encoding="utf-8")
        subprocess.run(["tar", "-czf", str(directory / "landing.tar.gz"), "-C", temp,
                        *sorted(LANDING_FILES)], check=True)

    (directory / "publication.json").write_text(json.dumps(publication(directory, release), indent=2) + "\n", encoding="utf-8")


def put(path, bucket, key, hex_digest, content_type, cache, account, credentials):
    expected = base64.b64encode(bytes.fromhex(hex_digest)).decode("ascii")
    result = json.loads(command(
        "aws", "s3api", "put-object", "--region", REGION, "--expected-bucket-owner", account,
        "--bucket", bucket, "--key", key, "--body", str(path), "--if-none-match", "*",
        "--checksum-algorithm", "SHA256", "--checksum-sha256", expected,
        "--content-type", content_type, "--cache-control", cache, "--output", "json", env=credentials,
    ))
    require(result.get("ChecksumSHA256") == expected, f"S3 did not confirm the checksum for {key}")


def upload(directory, content, account, credentials):
    release = content["release"]
    for item in content["files"]:
        name = item["path"]
        path = directory / name
        if name.startswith("static/"):
            key = f"assets/{release}/_next/{name}"
            put(path, STATIC_BUCKET, key, item["sha256"], MIME_TYPES[path.suffix],
                "public,max-age=31536000,immutable", account, credentials)
        else:
            put(path, PRIVATE_BUCKET, f"candidates/{release}/{name}", item["sha256"],
                "application/gzip", "no-store", account, credentials)
    marker = directory / "publication.json"
    put(marker, PRIVATE_BUCKET, f"candidates/{release}/publication.json", digest(marker).hex(),
        "application/json", "no-store", account, credentials)


def publish_operator(directory, release, profile, account):
    require(bool(profile) and re.fullmatch(r"[0-9]{12}", account or ""), "Use an approved temporary profile and the verified bucket owner")
    content = verify(directory, release)
    credentials = {key: value for key, value in os.environ.items()
                   if not key.upper().startswith("AWS_")}
    credentials.update(AWS_PROFILE=profile, AWS_PAGER="", AWS_EC2_METADATA_DISABLED="true")
    actual = command("aws", "sts", "get-caller-identity", "--region", REGION,
                     "--query", "Account", "--output", "text", env=credentials)
    require(actual == account, "Temporary profile account does not match the verified bucket owner")
    upload(directory, content, account, credentials)


def publish(directory, release):
    require(os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch" and
            os.environ.get("GITHUB_REF") == "refs/heads/main" and
            os.environ.get("GITHUB_REPOSITORY") == "raziquehasan/CloudPilot" and
            os.environ.get("PUBLISH_PERMISSIONS_VERIFIED") == "true", "Publication disabled")
    require(os.environ.get("GITHUB_SHA") == release.split("-")[0] and
            os.environ.get("GITHUB_RUN_ID") == release.split("-")[1] and
            os.environ.get("GITHUB_RUN_ATTEMPT") == release.split("-")[2], "Publication run mismatch")
    account = os.environ.get("S3_OWNER_ACCOUNT", "")
    role = os.environ.get("PUBLISH_ROLE_ARN", "")
    require(re.fullmatch(r"[0-9]{12}", account) and role == f"arn:aws:iam::{account}:role/CloudPilotPublicPublisher",
            "Publisher role or bucket owner is missing or invalid")
    content = verify(directory, release)

    try:
        url = os.environ["ACTIONS_ID_TOKEN_REQUEST_URL"]
        request = Request(url + ("&" if urlsplit(url).query else "?") + "audience=sts.amazonaws.com",
                          headers={"Authorization": "Bearer " + os.environ["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]})
        with urlopen(request, timeout=10) as response:
            token = json.load(response)["value"]
    except (KeyError, OSError, ValueError):
        raise SystemExit("OIDC token request failed") from None

    with tempfile.TemporaryDirectory() as temp:
        # Keep AWS configuration and credentials isolated from the runner's default provider chain.
        token_file = Path(temp) / "oidc-token"
        token_file.write_text(token, encoding="ascii")
        credentials = {
            "PATH": os.environ["PATH"], "AWS_CONFIG_FILE": f"{temp}/config",
            "AWS_SHARED_CREDENTIALS_FILE": f"{temp}/credentials", "AWS_EC2_METADATA_DISABLED": "true",
            "AWS_PAGER": "", "AWS_MAX_ATTEMPTS": "3",
        }
        try:
            # Exchange the short-lived assertion once, before starting uploads.
            temporary = json.loads(command(
                "aws", "sts", "assume-role-with-web-identity", "--region", REGION, "--role-arn", role,
                "--role-session-name", f"cloudpilot-{os.environ['GITHUB_RUN_ID']}-{os.environ['GITHUB_RUN_ATTEMPT']}",
                "--duration-seconds", "3600", "--web-identity-token", f"file://{token_file}",
                "--no-sign-request", "--output", "json", env=credentials, stderr=subprocess.DEVNULL,
            ))["Credentials"]
        except (subprocess.CalledProcessError, OSError, KeyError, ValueError):
            raise SystemExit("STS role assumption failed") from None

        credentials.update(AWS_ACCESS_KEY_ID=temporary["AccessKeyId"],
                           AWS_SECRET_ACCESS_KEY=temporary["SecretAccessKey"], AWS_SESSION_TOKEN=temporary["SessionToken"])
        try:
            upload(directory, content, account, credentials)
        except (subprocess.CalledProcessError, OSError, ValueError):
            raise SystemExit("S3 upload failed") from None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("prepare", "verify", "verify-live", "publish", "publish-operator"))
    parser.add_argument("release")
    parser.add_argument("directory", type=Path)
    parser.add_argument("--profile")
    parser.add_argument("--account")
    args = parser.parse_args()
    require(re.fullmatch(r"[a-f0-9]{40}-[1-9][0-9]*-[1-9][0-9]*", args.release), "Invalid release ID")
    directory = args.directory.resolve()
    if args.operation == "prepare":
        prepare(directory, args.release)
    elif args.operation in ("verify", "verify-live"):
        content = verify(directory, args.release, live=args.operation == "verify-live")
        if args.operation == "verify-live":
            print(f"Public homepage HTML and CSP match the verified landing for {args.release}")
        else:
            print(f"Verified landing archive, CSP and {len(content['files']) - 1} versioned assets under {content['asset_prefix']}")
    elif args.operation == "publish-operator":
        publish_operator(directory, args.release, args.profile, args.account)
    else:
        publish(directory, args.release)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError, tarfile.TarError) as error:
        # AWS errors can contain request details. Never print subprocess arguments or credentials.
        raise SystemExit(str(error) if type(error) is ValueError else "Public release operation failed") from None
