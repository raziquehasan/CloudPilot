# Coordinated Persona Dashboard and Persona Public activation

**Production NO-GO pending reviewed agent and credential changes.** The read-only Persona API review found two active, project-owned agents. Dashboard production v9 and Public production v4 were both `unlisted`. Both locally configured credentials could read version data and therefore fail the invocation-only requirement. The review made no production chat or configuration changes.

Build one signed CloudPilot release containing the reviewed containment change, PR #57, and both Persona integrations. Follow the existing two-EC2 procedure for role transition, drain, fresh evidence, isolated backend activation, application activation, and publication of the exact signed CDN assets. Keep both candidate Persona receipts absent during startup. Stage Persona after CDN verification and before admission reopening; the Phase 6 runbook makes this policy gate mandatory for every release because approvals are bound to the candidate `releaseId` and `manifestSha256`. [Submission containment rollout](production-submission-containment.md) · [Runbook gate](ec2-phase6-release-runbook.md#block-5--staged-feature-activation-and-live-canary)

## Persona evidence required before signing

- Keep both agents `unlisted` for this coordinated release. They remain reachable by the server-held invocation credentials and are excluded from Persona's public discovery. CloudPilot pins the approved agent ID and version for each audience and enforces its own rate limits. [Persona agent visibility](https://persona.hasanraiyan.me/docs/typescript/agents#create)
- Review the immutable production snapshot for each project-owned agent. For DeepAgents, the legacy `webSearchEnabled` flag can be absent only with an explicit empty `builtinTools` list. Sandbox, memory, frontend tools, image input, telephony and external attachments must pass the validator. Review the actual Dashboard read-only prompt and public product prompt privately. [Persona agent versions](https://persona.hasanraiyan.me/docs/typescript/agent-versions)
- Obtain a dedicated invocation credential with exactly `agent:invoke` per audience, and a separate audit credential in the corresponding project that can read agent versions. Obtain the exact scope list and public key ID from the owner's authoritative Credentials inventory. The reviewer binds that record to the internal credential ID returned by `whoami`. It also requires a runtime principal bound to the review identity, a successful scoped thread list, and a version-read denial from the invocation credential. [Persona credentials and principals](https://persona.hasanraiyan.me/docs/typescript/client#api-keys-and-scopes)
- Use distinct agent IDs, invocation credentials and audience-bound reviews. Record explicit approval if both agents share a Persona project. Persona credentials are project-scoped and the CloudPilot gateways isolate Dashboard and public identities. The public gateway supplies only public product context.

## Windows PowerShell operator review

Use the merged checkout, signed stage and private operator directory from the [containment signing procedure](production-submission-containment.md#windows-operator-workstation). Each `<audience>-plan.json` contains `agentId`, integer `version`, `versionId`, `projectId`, `credentialId`, HTTPS `baseUrl` and a distinct `reviewReference`. Each `<audience>-credential-inventory.json` contains `credentialId`, `internalCredentialId`, `projectId` and the authoritative `scopes` list. Keep both outside the repository. These JSON inputs carry identifiers, never secrets.

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$releaseId = (Get-Content -LiteralPath (Join-Path $stage 'console-release-id') -Raw).Trim()
if ($releaseId -cnotmatch "^$commit-[1-9][0-9]*-[1-9][0-9]*$") { throw 'Wrong release ID' }
$manifestSha = (Get-FileHash -LiteralPath (Join-Path $stage 'manifest.json') -Algorithm SHA256).Hash.ToLowerInvariant()
$reviewInputs = Read-Host 'Private Persona review inputs directory'
$policyDir = Join-Path $private 'persona-policy'
New-Item -ItemType Directory -Path $policyDir | Out-Null
$agents = @{}
Push-Location $checkout
try {
    npm ci
    foreach ($audience in @('dashboard', 'public')) {
        $plan = Join-Path $reviewInputs "$audience-plan.json"
        $inventory = Join-Path $reviewInputs "$audience-credential-inventory.json"
        $audit = Read-Host "$audience audit credential" -AsSecureString
        $invoke = Read-Host "$audience invocation credential" -AsSecureString
        try {
            $env:PERSONA_REVIEW_CREDENTIAL = [Net.NetworkCredential]::new('', $audit).Password
            $env:PERSONA_INVOCATION_CREDENTIAL = [Net.NetworkCredential]::new('', $invoke).Password
            $result = & node --import tsx apps/web/scripts/review-persona-agent.mts $plan $inventory $audience
            $agents[$audience] = ($result -join "`n") | ConvertFrom-Json
        } finally {
            Remove-Item Env:PERSONA_REVIEW_CREDENTIAL,Env:PERSONA_INVOCATION_CREDENTIAL -ErrorAction SilentlyContinue
            $audit.Dispose()
            $invoke.Dispose()
        }
    }
} finally {
    Pop-Location
}
if ($agents.dashboard.agentId -eq $agents.public.agentId -or
    $agents.dashboard.credentialId -eq $agents.public.credentialId) { throw 'Shared Persona agent or credential' }
$policy = Join-Path $policyDir 'policy.json'
$signature = Join-Path $policyDir 'policy.sig'
[ordered]@{
    format = 'phase6.1-persona-v1'
    releaseId = $releaseId
    manifestSha256 = $manifestSha
    dashboard = $agents.dashboard
    public = $agents.public
} | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $policy -Encoding utf8NoBOM
openssl dgst -sha256 -sign $signer -out $signature $policy
openssl dgst -sha256 -verify (Join-Path $stage 'signing.pub') -signature $signature $policy
$policySha = (Get-FileHash -LiteralPath $policy -Algorithm SHA256).Hash.ToLowerInvariant()
scp -r $policyDir "${control}:cloudpilot-persona-$commit"
```

Retain the independently approved policy digest and existing signer pin privately. Transfer only the two signed policy files. Keep audit credentials, invocation secrets and the offline signing key outside all release archives.

## Control-plane EC2 activation

Use the approved `commit`, `release_id`, `trusted_key_sha`, `tool` and `stage` from the containment session. Keep the submission ingress include in the effective HTTPS vhost. The signed restricted config authenticates Dashboard through Nginx and the API workspace check. Public accepts only GET `/api/persona/public/agents`, POST `/api/persona/public/threads`, and POST `/api/persona/public/chat`. The public proxy forwards only the guest cookie and strips Authorization.

The active web process must have the release ID from its signed release, `NODE_ENV=production`, `NEXT_PUBLIC_EDGE=true`, `API_INTERNAL_URL=http://127.0.0.1:8101`, `PERSONA_ASSISTANT_READ_ONLY=false`, and blank `PERSONA_PUBLIC_AGENT_ID` and `NEXT_PUBLIC_PERSONA_PUBLIC_AGENT_ID`. Use the approved signed build with the production public API origin.

```bash
set -euo pipefail
[[ $(hostname -s) == ip-172-31-8-205 ]]
policy="$stage/persona-policy"
secrets="/etc/cloudpilot/persona-release-secrets/$release_id"
sudo install -d -o root -g root -m 0700 "$policy" "$secrets"
for file in policy.json policy.sig; do
  sudo install -o root -g root -m 0600 "$HOME/cloudpilot-persona-$commit/$file" "$policy/$file"
done
read -rp 'Approved Persona policy SHA-256: ' policy_sha
[[ $policy_sha =~ ^[0-9a-f]{64}$ ]]
[[ $(sudo sha256sum "$policy/policy.json" | cut -d ' ' -f1) == "$policy_sha" ]]
for audience in dashboard public; do
  sudo test ! -e "/etc/cloudpilot/persona/$release_id/$audience.enabled"
done
sudo nginx -t
[[ $(curl -sS --resolve getcloudpilot.in:443:127.0.0.1 -o /dev/null -w '%{http_code}' \
  https://getcloudpilot.in/api/persona/public/agents) == 404 ]]

# Populate the four root-only files through the approved secret store.
# dashboard.credential, public.credential, public.redis, public.redis-admin
for file in dashboard.credential public.credential public.redis public.redis-admin; do
  [[ $(sudo stat -c '%u:%a:%h' "$secrets/$file") == 0:600:1 ]]
done
sudo bash -ec 'umask 077; set -C; openssl rand -hex 32 > "$1/public.session"' _ "$secrets"
sudo python3 -I "$tool/cloudpilot-persona-redis-acl.py" "$secrets/public.redis" "$secrets/public.redis-admin"
sudo python3 -I "$tool/cloudpilot-release-evidence.py" --phase6 "$commit" deploy check-submission-barrier

for audience in dashboard public; do
  sudo "$tool/cloudpilot-persona-activation.sh" enable "$audience" "$release_id" \
    "$trusted_key_sha" "$policy_sha" "$policy" "$secrets"
  receipt="/etc/cloudpilot/persona/$release_id/$audience.enabled"
  [[ $(sudo stat -c '%U:%G:%a:%h' "$receipt") == root:cloudpilot-web:640:1 ]]
  sudo jq -e --arg audience "$audience" --arg release "$release_id" --arg digest "$policy_sha" \
    '.audience == $audience and .releaseId == $release and .policySha256 == $digest' "$receipt" >/dev/null
done
[[ $(curl -sS --resolve getcloudpilot.in:443:127.0.0.1 -o /dev/null -w '%{http_code}' -X POST \
  https://getcloudpilot.in/api/persona/public/chat) == 503 ]]
```

The public Redis account must be the named Persona account in `submission-redis.json`. Use numeric loopback, database 0, and a separate operator URI. The runtime receives the two audience-specific invocation credentials, plus the public Redis URI and guest-session key. Audit and Redis operator credentials stay outside the web runtime. The activation script creates the audience-specific receipts only after verification. If activation of either audience fails, keep ingress sealed and disable any receipt created by the current change.

## Isolated EC2 and coordinated reopen

Persona secrets and policy stay on the control plane. On the existing isolated EC2, verify the backend candidate and the dispatch fence from the containment session before the authorized reopen.

```bash
[[ $(hostname -s) == ip-172-31-14-213 ]]
sudo docker port "$candidate" 8090/tcp | grep -qx '127.0.0.1:18090'
[[ $(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:18090/healthz) == 401 ]]
[[ $(curl -sS -o /dev/null -w '%{http_code}' -X POST "http://172.31.14.213:$dispatch_port/v1/builds") == 503 ]]
```

Use the containment runbook to reopen backend dispatch, restore scoped Redis queue writes, advance the audited database epoch, and open public submission last. Independent operator approval is required for reopening. Keep external producers contained until the portfolio acceptance result is recorded.

## Windows smoke tests and acceptance

Use the approved operator network for Dashboard. Prepare a private curl configuration file holding a temporary test user's CloudPilot session cookie. Verify selected workspace evidence and denial of a foreign thread or deployment with two distinct test users or workspaces. For Public, use a fresh guest cookie jar.

```powershell
$origin = 'https://getcloudpilot.in'
$workspace = Read-Host 'Approved test workspace UUID'
$sessionFile = Read-Host 'Private curl configuration with the test session cookie'
$dashboard = "$origin/api/persona/workspace/$workspace"
$found = curl.exe --fail --silent --show-error --config $sessionFile "$dashboard/agents" | ConvertFrom-Json
if ($found.items.Count -ne 1 -or $found.items[0].id -cne $agents.dashboard.agentId) { throw 'Unexpected Dashboard agent' }
$thread = '{}' | curl.exe --fail --silent --show-error --config $sessionFile -H "Origin: $origin" -H 'Content-Type: application/json' --data-binary '@-' "$dashboard/threads" | ConvertFrom-Json
$dashboardThread = $thread.data._id ?? $thread._id ?? $thread.data.id ?? $thread.id
if (-not $dashboardThread) { throw 'Missing Dashboard thread ID' }
$dashboardPrompt = @{
    threadId = $dashboardThread
    context = @{ workspaceId = $workspace }
    messages = @(@{role='user'; content='Why did my latest deployment fail? Use the actual workspace data, cite the recorded failure and link me to the logs.'})
} | ConvertTo-Json -Depth 6 -Compress
$dashboardPrompt | curl.exe --fail --silent --show-error --no-buffer --config $sessionFile -H "Origin: $origin" -H 'Content-Type: application/json' --data-binary '@-' "$dashboard/chat"
$public = "$origin/api/persona/public"
$guestJar = Join-Path $private 'persona-public-smoke.cookies'
$guestHeaders = Join-Path $private 'persona-public-smoke.headers'
$found = curl.exe --fail --silent --show-error --cookie-jar $guestJar --dump-header $guestHeaders "$public/agents" | ConvertFrom-Json
if ($found.items.Count -ne 1 -or $found.items[0].id -cne $agents.public.agentId) { throw 'Unexpected public agent' }
$setCookie = Get-Content -LiteralPath $guestHeaders | Where-Object { $_ -match '^set-cookie: cloudpilot_public_guest=' }
if (-not ($setCookie -match '; Secure' -and $setCookie -match '; HttpOnly' -and $setCookie -match '; SameSite=Strict')) { throw 'Guest cookie attributes differ' }
$create = @{ agentId = $agents.public.agentId } | ConvertTo-Json -Compress
$thread = $create | curl.exe --fail --silent --show-error --cookie $guestJar -H "Origin: $origin" -H 'Content-Type: application/json' --data-binary '@-' "$public/threads" | ConvertFrom-Json
$prompt = @{ agentId = $agents.public.agentId; threadId = $thread.data.id; messages = @(@{role='user'; content='What can CloudPilot do?'}) } | ConvertTo-Json -Depth 6 -Compress
$prompt | curl.exe --fail --silent --show-error --no-buffer --cookie $guestJar -H "Origin: $origin" -H 'Content-Type: application/json' --data-binary '@-' "$public/chat"
```

Use an approved Dashboard test workspace whose latest deployment is a known failed test deployment. Compare the actual response with its recorded deployment status and log evidence. Ask a follow-up in the same thread and reload the page to confirm conversation history. Open the public homepage in a fresh guest browser, verify the widget is visible, and ask two related product questions in the same conversation. Require nonempty response text and normal completion for each audience.

Verify the guest cookie's Secure, HttpOnly and SameSite=Strict attributes and rejection of a foreign origin, a foreign thread and the Dashboard agent ID. Exercise the configured rate limit only with the approved synthetic guest. Confirm both browser sessions receive their expected routes and matching CDN assets. Retain results privately without saving credentials or session tokens to evidence. Initiate a **new** portfolio deployment and verify the approved commit, isolated container identity and external HTTPS content using the containment runbook. [Portfolio acceptance](production-submission-containment.md#reopen-and-verify-a-real-portfolio-deployment)

## Rollback

```bash
[[ $(hostname -s) == ip-172-31-8-205 ]]
sudo "$tool/cloudpilot-persona-activation.sh" disable public "$release_id"
sudo "$tool/cloudpilot-persona-activation.sh" disable dashboard "$release_id"
sudo test ! -e "/etc/cloudpilot/persona/$release_id/public.enabled"
sudo test ! -e "/etc/cloudpilot/persona/$release_id/dashboard.enabled"
```

Disable the affected receipt before changing credentials. In-flight streams can continue until their deadlines. For application or backend rollback, reclose ingress and admission, collect fresh rollback evidence, and restore the previous reviewed release and landing pointer if changed. Retain previous versioned CDN objects. A previous release's Persona policy and receipts require separate review. [Submission containment rollback](production-submission-containment.md#rollback)
