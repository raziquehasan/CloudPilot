# EC2 operator batches for 0a4afa1

**NO-GO until independently approved evidence is complete.** The application target is `0a4afa180bb5a4481548b619606fac031800b4b0`. The rollback application is `b41e226c7605e6431f2116c01ad250b690537789`. Use the separately reviewed toolkit commit. The commands below are for the authorized operator. Paths beginning with `approved_` in variable names refer to independently approved private inputs.

## A. Synchronize the repository and prepare signed artifacts off-host

```powershell
git switch main
git pull --ff-only origin main
git rev-parse HEAD
```

For the restricted SSH tunnel build, check out the exact application commit in a clean Linux builder with Node 22, no private dotenv files and no production credentials. Pin the approved npm version and record tool versions and test results privately. Reuse the staged build only if it passes signed verification, including the tunnel API origin, and the frontend smoke tests. A build with a different `NEXT_PUBLIC_API_URL` requires a rebuild because Next.js embeds that value at build time.

```bash
set -euo pipefail
umask 077
test "$(git rev-parse HEAD)" = 0a4afa180bb5a4481548b619606fac031800b4b0
test -z "$(git status --porcelain)"
git diff --exit-code HEAD -- package-lock.json
sha256sum package-lock.json
test -z "$(find . apps/web apps/api apps/worker -maxdepth 1 -type f -name '.env*' ! -name '.env.example' -print)"
npm ci
env -i PATH="$PATH" HOME="$HOME" CI=1 NEXT_TELEMETRY_DISABLED=1 \
  NEXT_PUBLIC_API_URL=http://localhost:8100 \
  DATABASE_URL=postgresql://fixture:fixture@127.0.0.1:1/cloudpilot_build npm run build
grep -rFq 'http://localhost:8100' apps/web/.next/static
```

After independent review of artifact contents and filesystem modes, the trusted signer records `platform`, `node`, `npm`, `build`, `tests` and `frontend_inputs` in the private provenance JSON. The last value is exactly `http://localhost:8100`. Sign the complete manifest on the signing host. Distribute only the public key, manifest and signature. Pin the public key digest from an independent channel. Separately record the digest of a toolkit archive created from the reviewed Git commit, and verify the digest against an independently authenticated copy before staging it.

```bash
python3 -I "$reviewed_toolkit/cloudpilot-release-verify.py" manifest "$built_checkout" "$private_provenance" > "$private_manifest"
openssl dgst -sha256 -sign "$offline_signing_key" -out "$private_signature" "$private_manifest"
git archive --format=tar "$approved_toolkit_commit" -- \
  infrastructure/aws/cloudpilot-release.sh infrastructure/aws/cloudpilot-release-verify.py \
  infrastructure/aws/cloudpilot-release-evidence.py infrastructure/aws/cloudpilot-release-migrate.py > "$private_toolkit_tar"
sha256sum "$private_toolkit_tar"
```

## B. Read-only EC2 checks and separately approved toolkit staging

Keep host outputs private. The commands below read the baseline and do not invoke any deploy mode. Stage the four reviewed files only under the approved root-owned toolkit path after authenticating the archive. Keep existing artifacts and incident directories in place. Provision protected runtime inputs outside the immutable application tree.

```bash
old=/home/ubuntu/CloudPilot
target=/home/ubuntu/cloudpilot-releases/0a4afa1
tool=/usr/local/libexec/cloudpilot/release-0a4afa1
in=/etc/cloudpilot/release-0a4afa1
test "$(git -C "$old" rev-parse HEAD)" = b41e226c7605e6431f2116c01ad250b690537789
test "$(git -C "$target" rev-parse HEAD)" = 0a4afa180bb5a4481548b619606fac031800b4b0
systemctl show cloudpilot-api.service cloudpilot-web.service cloudpilot-worker.service \
  -p ActiveState -p SubState -p User -p Group -p WorkingDirectory -p NRestarts -p NeedDaemonReload
systemctl list-jobs --no-pager
df -h -- "$old" "$target" /var/lib
free -h
# Use the privately retained authoritative OAuth backup file.
cmp -s -- "$old/apps/api/src/controllers/github-auth.controller.ts" "$approved_oauth_backup" \
  && printf '%s\n' 'Retained OAuth source matches the approved backup'
sudo python3 -I "$tool/cloudpilot-release-verify.py" verify "$target" \
  "$in/manifest.json" "$in/manifest.sig" "$in/signing.pub" "$approved_key_digest" \
  --immutable --frontend-origin http://localhost:8100
sudo python3 -I "$tool/cloudpilot-release-verify.py" configuration-diagnostic "$private_configuration_plan"
sudo python3 -I "$tool/cloudpilot-release-verify.py" permissions-diagnostic "$private_permissions_plan"
```

Verify the protected settings without dumping environment values. The browser starts at `http://localhost:3100` and uses API origin `http://localhost:8100`. CORS must allow the exact web origin with credentials. The registered callback and server callback setting must agree on `http://localhost:8100/api/v1/auth/github/callback`. The target web server uses `API_INTERNAL_URL=http://127.0.0.1:8000`. Keep production Secure, HttpOnly and SameSite cookie policy. Check browser cookie acceptance over the localhost tunnel with the actual approved OAuth application before cutover approval. For public access, prepare a separate HTTPS build and register the corresponding HTTPS callback.

```powershell
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:3100:127.0.0.1:3000 -L 127.0.0.1:8100:127.0.0.1:8000 ubuntu@<approved-ec2-host>
```

## C. Resolve the nine gates before requesting a maintenance window

Review signed provenance, effective flags and identities, primary PostgreSQL and Redis/BullMQ grants, Docker and dependency continuity, and metadata firewall enforcement. Verify fresh backup checksum and approved isolated restore, deployment and incident evidence retention, and rollback access. Inspect artifact read permissions under the actual service identities. Require root-owned immutable artifacts and separately provision approved writable Next.js cache and worker work directories. Keep live AWS inventory, automatic recovery, manual recovery and authenticated Persona disabled. Preserve existing approved monitoring and alerts.

The checked-in collector can produce authoritative queue, database outbox and recovery drain observations under the scoped observer configuration. Other gates need independently reviewed evidence from their approved source. Configuration and permissions diagnostics do not publish gate verdicts. Stop if any observer or attestation provider is unavailable. No record may be created merely to satisfy the runner.

For the runner's `preflight` command, the five release gates must already be present in the preflight scope. Preserve that evidence privately before switching to an empty evidence directory and a deploy-scoped observer configuration. The collector refuses to replace records from a different mode, even if they expired. Collect fresh deploy-scoped release gates as well as the four drain gates. For rollback, preserve the deploy evidence and repeat the scope change for rollback. Leave both legacy incident directories in place.

During the separately approved maintenance window, enforce independent containment of **both pins** and all direct producers. Retain the barrier while accepted work settles and throughout cutover. The three drain collectors perform two observations each. Use the boot, Docker and firewall invocation identities, exact old/new SHA, action mode, trusted reference and observed time in all evidence. The five release gates expire after 900 seconds and the four drain gates after 120 seconds. Budget for observer intervals, artifact re-verification and operator prompts within the drain window.

```bash
sudo "$tool/cloudpilot-release.sh" preflight
# Only after the authorized external barrier is in place and the observer inputs are approved:
for gate in queue-drain database-outbox-drain recovery-drain; do
  sudo python3 -I "$tool/cloudpilot-release-evidence.py" deploy "$gate" --publish || exit 1
done
```

## D. Downtime and migration command

**Do not execute unless all nine gates pass, the actual full-stack rehearsal passes, the approved backup is fresh and the maintenance window is authorized.** Keep independent containment in force. The runner performs service shutdown, Prisma application, ledger validation and sequential service activation. The expected baseline is 19 finished migrations, with 22 afterward and admission CLOSED at epoch 0.

```bash
sudo "$tool/cloudpilot-release.sh" deploy
```

## E. Verify and, if separately authorized, roll back

```bash
curl -q --noproxy '*' -fsS --max-time 5 -o /dev/null http://127.0.0.1:8000/api/v1/health/ready
curl -q --noproxy '*' -fsS --max-time 5 -o /dev/null http://127.0.0.1:3000/login
test "$(curl -q --noproxy '*' -sS --max-time 5 -o /dev/null -w '%{http_code}' \
  http://127.0.0.1:3000/assistant-preview)" = 404
systemctl show cloudpilot-api.service cloudpilot-web.service cloudpilot-worker.service \
  -p ActiveState -p SubState -p WorkingDirectory -p NRestarts
```

Confirm worker readiness, dependency continuity, feature flags, and authenticated dashboard and OAuth behavior through the tunnel using the approved low-privilege test account. Require separate authorization to reopen admission. For rollback after a verified migration, re-establish containment, close target admission, settle all lifecycle and recovery work, prove the legacy worker safe against remaining queues and schema, and refresh the rollback gates. Then run `sudo "$tool/cloudpilot-release.sh" rollback` only under the rollback approval. If migration outcome is uncertain, keep both stacks stopped and reconcile actual schema and ledger with the database owner. Preserve the original OAuth modification, transaction state and incident directories.
