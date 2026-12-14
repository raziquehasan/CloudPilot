# Public landing deployment procedure

Deploys the CloudPilot public landing page to `https://getcloudpilot.in` using only existing infrastructure:
the EC2 host running Nginx with a Let's Encrypt certificate, the S3 static bucket and CloudFront distribution
that serve versioned assets, and GitHub Actions OIDC publishing to the artifacts bucket.

The landing is static and needs no dashboard, API, queue, database, migration, ACM certificate, Terraform
apply, ECR image, or AWS account upgrade. The private dashboard, API and customer deployment engine are not
touched by this procedure and remain protected.

## Prerequisites (existing infrastructure, no new resources)

- EC2 host running Nginx, with the Let's Encrypt certificate for `getcloudpilot.in` at
  `/etc/letsencrypt/live/getcloudpilot.in/{fullchain.pem,privkey.pem}` and the port-80 ACME vhost preserved.
- Nginx vhost template `infrastructure/nginx/cloudpilot-site.conf` (root `/srv/cloudpilot/landing/current`).
- Landing headers template `infrastructure/nginx/landing-headers.conf` and access template
  `infrastructure/nginx/access-closed.conf` (`/login` and `/signup` return 503 with `/access.html`).
- S3 bucket `cloudpilot-prod-static-assets` (public, immutable versioned assets) and
  `cloudpilot-prod-build-artifacts` (private candidates), region `ap-southeast-2`.
- CloudFront distribution `d2a6s42jlrl91n.cloudfront.net` with an OAC to the static bucket.
- GitHub OIDC provider, role `CloudPilotPublicPublisher` (trust:
  `infrastructure/aws/public-publisher-trust.json`, permissions:
  `infrastructure/aws/public-publisher-permissions.json`), protected `main`, and the
  `cloudpilot-production-publish` GitHub environment restricted to `main`.
- Repository variable `CLOUDPILOT_PUBLISH_PERMISSIONS_VERIFIED=true` (set only after the AWS policy, GitHub
  environment and permissions are verified) and environment variables
  `CLOUDPILOT_AWS_ROLE_ARN` and `CLOUDPILOT_S3_OWNER_ACCOUNT`.

## 1. Build and verify the landing candidate (CI)

Dispatch "Public release candidate" from protected `main` with `publish` off. The build job compiles the app
with `NEXT_PUBLIC_EDGE=true`, `NEXT_PUBLIC_API_URL=https://getcloudpilot.in` and
`CLOUDPILOT_RELEASE_ID=<commit>-<run ID>-<run attempt>`, generating a versioned build whose
`assetPrefix` is `https://d2a6s42jlrl91n.cloudfront.net/assets/<release>`.

`public-release.py prepare` then checks out cleanly at the release commit, verifies the production API origin
and CSRF cookie are in the browser build, copies versioned static assets to a staging directory, builds
`landing.tar.gz` (`index.html`, `favicon.svg`, `favicon.ico`, `access.html`, `landing-headers.conf`) with the
per-build inline-script CSP appended, and writes `publication.json` (SHA-256 per file, `asset_prefix`,
`scope: landing-only`).

CI verifies the landing references its exact versioned CDN assets and that `publication.json` matches the
checksummed files. Preparation and verification both reject a built homepage containing the retired account
restriction notice, including the inline Next.js payload.

## 2. Publish to S3 (CI)

Dispatch from protected `main` with `publish` on and approve the `cloudpilot-production-publish` environment.
The publish job verifies each file's SHA-256 before requesting temporary credentials via GitHub OIDC, uses
`If-None-Match: *`, and confirms S3 returns the checksum.

- Versioned static assets → `s3://cloudpilot-prod-static-assets/assets/<release>/_next/...`
  (`public,max-age=31536000,immutable`).
- `landing.tar.gz` and `publication.json` → `s3://cloudpilot-prod-build-artifacts/candidates/<release>/`
  (`no-store`).

`publication.json` is written last, so an interrupted upload never publishes an incomplete marker. The release
ID is `<commit>-<run ID>-<run attempt>`. Rerun all jobs for a fresh attempt. Preserve objects referenced by
live and rollback configurations.

## 3. Stage and validate the landing on EC2 (operator)

Through approved short-lived operator access, retrieve `publication.json` and `landing.tar.gz` from the
artifacts bucket. Verify the marker matches the reviewed workflow run and the archive matches its SHA-256.

Extract the landing files into a new root-owned versioned directory
`/srv/cloudpilot/landing/<release>`. Point the HTTPS vhost at that directory by atomically replacing the
`/srv/cloudpilot/landing/current` symlink and include the matching generated `landing-headers.conf`. Keep the
already approved access include and the existing TLS certificate paths and port-80 ACME configuration.
Apply the closed access include tests below for a landing-only host. For a combined Phase 6 release,
preserve the approved console and Persona routing and verify their existing authentication behavior.

Run `nginx -t`, then with an isolated staging listener check:
- `/` returns `index.html`,
- the `Content-Security-Policy` header is present and matches the archived HTML,
- versioned CDN resources load with correct content types and cache headers,
- `/login` and `/signup` return the restricted-access page with status 503,
- `/dashboard`, `/api/v1/auth/me`, `/api/persona/`, `/health`, `/metrics` and `/socket.io/` return 404.

## 4. Activate and roll back

In a separately authorized change window, install the validated Nginx configuration, gracefully reload Nginx
and repeat the checks. Landing activation requires no application service restart or database migration.

Publishing assets to CloudFront and activating the Next.js console leave the origin's landing directory
selection in place. For a release that changes the homepage, record the previous symlink target and matching
headers, then activate the new landing HTML and its matching CSP together. From the operator workstation,
use the verified release toolkit and the materialized landing artifact with its `static` directory,
`landing.tar.gz`, and `publication.json`:

```bash
python3 -I "$VERIFIED_TOOL/public-release.py" verify-live "$RELEASE_ID" "$LANDING_ARTIFACT"
```

The read-only check compares the live HTML and CSP with the approved archive on ordinary and cache-busted
requests. A successful status or a current console build ID alone cannot establish that the landing was
activated. If verification reports different content, inspect the active landing target and the HTML's
versioned asset prefix. Refresh in a fresh browser session, confirm the Sign up and Log in links and dashboard
preview, and verify that an unauthenticated dashboard request still follows the configured access policy.

To roll back, restore the previous `/srv/cloudpilot/landing/current` symlink and matching CSP/root, run
`nginx -t`, reload Nginx, and repeat the checks.

## Out of scope for this release

The restricted console (dashboard/API), runtime candidates, migration ledger and rollback gates, customer
deployment engine, ACM certificates, Terraform, ECR images and AWS account upgrades are not part of the
landing-only procedure and remain unchanged and protected.
[Restricted production console release](production-console.md)
