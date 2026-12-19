# Signed production console release for 7403edc

For permanent public access on a current Phase 6 release, follow the [signed console access mode procedure](production-console-access.md). The older restricted pilot below remains historical deployment guidance for the pinned 7403edc release.

The application pin is **7403edcf92e6aeb40fd39f9ea3f44d0d64864c8e**. The reviewed rollback pin is **b41e226c7605e6431f2116c01ad250b690537789** at /home/ubuntu/CloudPilot. A host already running a different baseline needs separate pin and ledger review. The console runner uses its own state and input directories and refuses an unrecognized baseline. The original 0a4afa1 tunnel runner remains available by omitting the console option.

## Prepare and sign off-host

1. Use the existing [Full-stack release rehearsal workflow](../.github/workflows/release-rehearsal.yml) on Linux. Its console matrix builds the exact application with Node 22, verifies the production build, and rehearses cutover, migration failure, startup failure and interrupted cutover on disposable state. The manual package job clones the exact application pin even when the toolkit ref differs. It packages the complete Linux application and dependencies, the toolkit commit, and the matching landing and CDN assets.
2. Use [ConsoleRelease.ps1](../infrastructure/aws/ConsoleRelease.ps1) from Windows to create a separate transport recipient and request the package. The public repository receives only its public certificate. The Actions artifact is an AES-GCM encrypted CMS envelope. Store the private transport key securely outside the checkout. The existing offline release signing key is used only for signing. Use an independently reviewed toolkit commit and retain the envelope digest from the authenticated build log.

~~~powershell
$release = 'infrastructure/aws/ConsoleRelease.ps1'
$private = Join-Path $env:LOCALAPPDATA 'CloudPilot-7403edc-transport'
& $release NewRecipient -PrivateDirectory $private -OpenSsl 'C:\Program Files\Git\usr\bin\openssl.exe'
& $release Request -Ref $approvedToolkitRef -Certificate (Join-Path $private 'transport.pem') -OpenSsl 'C:\Program Files\Git\usr\bin\openssl.exe'
& $release Download -RunId $approvedRun -ToolkitCommit $approvedToolkitCommit -EnvelopeSha256 $approvedEnvelopeDigest -PrivateDirectory $private
& $release Stage -StageDirectory $privateWindowsStage -Envelope (Join-Path $private 'cloudpilot-console.cms') -TransportKey (Join-Path $private 'transport.key') -ToolkitCommit $approvedToolkitCommit -EnvelopeSha256 $approvedEnvelopeDigest
& $release Sign -StageDirectory $privateWindowsStage -OfflineSigningKey $existingOfflineKey -TrustedSigningKeySha256 $independentKeyDigest
~~~

Use Python 3.12+ and OpenSSL on the approved Windows signing workstation. Set the stage directory to a new child of the protected transport directory. The Windows stage verifies the transport and checksums while retaining the Linux archives and their modes. Review the exact build, checked-in toolkit, workflow results and provenance before signing. The signer derives the public key from the existing key and checks its independently pinned digest before writing a signature. Retain the ciphertext, receipt, signed manifest and verification evidence privately. The fixture packaging run uses disposable keys and provides no deployable signature.

3. The authorized release operator can publish the exact staged landing-assets tree through the existing public release script and short-lived operator profile after permissions and CloudFront delivery are verified. Its asset paths must match the signed build ID. Keep the landing-only Nginx include active. Follow the [landing delivery preflight](public-production.md) for CDN and CORS checks.

## Stage the verified console

After independent approval, transfer the signed stage through the existing private channel. On an approved Linux staging system, run the bundle helper with materialize, the transferred stage path and a new destination. It reconstructs the Linux archives and independently compares the full application manifest before installation. The console runner expects the root-owned application at /home/ubuntu/cloudpilot-releases/7403edc, the independently authenticated toolkit at /usr/local/libexec/cloudpilot/release-7403edc and the inputs below at /etc/cloudpilot/release-7403edc. Preserve signed file modes and independent file inodes. The release root and its parent must be root-owned without group or other write permission. Keep writable service caches and worker state outside the signed tree.

Install manifest.json, manifest.sig, signing.pub, signing.sha256, frontend-origin, console-release-id, migration.json, api.env and web.env as separate root-owned mode-0600 files in a mode-0700 input directory. Install migration.json only from the approved operator input for the single local primary and existing restricted Prisma executor. The ledger check requires the original 19 finished migrations and verifies all 22 after deploy, closed admission, and settled dispatch and recovery before rollback.

Set api.env for the candidate with the following exact literals and the seven approved GitHub App and OAuth values accepted by [the overlay validator](../infrastructure/aws/cloudpilot-release-console-config.py). The GitHub App setup URL is https://getcloudpilot.in/api/v1/github/installations/callback. Configure the production registrations and preserve approved credentials outside the repository.

~~~dotenv
NODE_ENV=production
PUBLIC_EDGE_ENABLED=true
HOST=127.0.0.1
PORT=8101
API_VERSION=v1
CORS_ORIGIN=https://getcloudpilot.in
GITHUB_CALLBACK_URL=https://getcloudpilot.in/api/v1/auth/github/callback
GITHUB_INSTALLATION_OAUTH_CALLBACK_URL=https://getcloudpilot.in/api/v1/github/installations/authorize/callback
~~~

Use the exact release ID from the receipt in web.env.

~~~dotenv
NODE_ENV=production
NEXT_PUBLIC_EDGE=true
NEXT_PUBLIC_API_URL=https://getcloudpilot.in
CLOUDPILOT_RELEASE_ID=<release ID>
API_INTERNAL_URL=http://127.0.0.1:8101
CLOUDPILOT_READINESS_API_PORT=8101
PERSONA_PUBLIC_AGENT_ID=
NEXT_PUBLIC_PERSONA_PUBLIC_AGENT_ID=
~~~

The runner generates the candidate systemd overrides and checks the exact web command, overlay precedence, listener ownership and loopback binds. Both running and candidate API/worker services require inherited trusted-only flags and approved repository configuration. Keep RUNTIME_TRUSTED_LOCAL_ONLY=true, BUILD_TRUSTED_LOCAL_ONLY=true for the worker, and set BUILD_TRUSTED_REPOSITORIES explicitly on both. Preserve the existing disabled automatic recovery, manual recovery, AWS inventory, worker health monitoring and authenticated Persona flags required by the release gates. Authenticate all service identities, dependencies, configuration and workload metadata firewall per the [existing operator gates](ec2-release-0a4afa1-operator.md).

## Collect evidence, cut over and roll back

Use a mode-0700 /var/lib/cloudpilot-release-evidence-7403edc directory and the existing root-owned observer scope format in /etc/cloudpilot/release-7403edc-observers.json. Set the two exact pins, phase, boot and invocation IDs, approved review reference, observation interval, Redis observer values, and independently approved workload counts. Add approved_repositories with the exact allowlist and dependency_containers with postgres and redis mapped to their approved full Docker IDs. Pin the observer PostgreSQL service and pgpass under /etc/cloudpilot/release-7403edc-observer.pg_service.conf and /etc/cloudpilot/release-7403edc-observer.pgpass. The host observer checks actual service settings and process identity, loopback dependency bindings, read-only authenticated PostgreSQL and Redis probes, and the installed metadata firewall and Docker routing policy. A host with a different network topology requires review.

Use the explicit operator attestation mode only after independently verifying release provenance, identity and filesystem permissions, or containment of all producers and ingress for the submission-barrier gate. The existing permissions diagnostic accepts the console pin through the console option. Each record is scoped to the reviewed phase and both commits. Retain prior evidence before switching phases. Keep the authenticated production ingress and all producers contained until separately approved.

~~~bash
tool=/usr/local/libexec/cloudpilot/release-7403edc
phase=preflight
for gate in effective-flags dependency-health metadata-firewall; do
  sudo python3 -I "$tool/cloudpilot-release-evidence.py" --console "$phase" "$gate" --publish || exit 1
done
for gate in release-provenance identity-permissions; do
  sudo python3 -I "$tool/cloudpilot-release-evidence.py" --console "$phase" "$gate" --attest || exit 1
done
sudo "$tool/cloudpilot-release.sh" --console preflight
~~~

In the approved maintenance window, repeat release evidence under the deploy scope. After establishing the independent barrier, attest submission-barrier and publish the three drain observations. The runner requires fresh evidence and explicit confirmations before stopping services. Use the same gates under rollback scope before rollback and keep ingress closed if ledger or state is uncertain.

~~~bash
phase=deploy
sudo python3 -I "$tool/cloudpilot-release-evidence.py" --console "$phase" submission-barrier --attest
for gate in queue-drain database-outbox-drain recovery-drain; do
  sudo python3 -I "$tool/cloudpilot-release-evidence.py" --console "$phase" "$gate" --publish || exit 1
done
sudo "$tool/cloudpilot-release.sh" --console deploy

# In the independently approved rollback window after fresh rollback evidence
sudo "$tool/cloudpilot-release.sh" --console rollback
~~~

Before enabling the restricted Nginx include, verify the signed candidate, provider redirects and isolated ports 3101 and 8101. Rehearse the complete trusted-user path with an approved repository, health checks and logs. Use a separately controlled workload hostname with its own valid HTTPS certificate on a separate registrable site. A unique managed customer URL remains outside this rollout. Restore the landing-only include first when rolling back ingress. The runner handles application rollback separately and preserves the signed-release and database gates.
