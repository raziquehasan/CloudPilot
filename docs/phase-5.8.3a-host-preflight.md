# Phase 5.8.3A — Read-only EC2 host preflight

## Scope and reference

This is a preparation artifact. No commands below were run on the host.
The first separately authorized session may use passive host inspection.
Loopback health requests require an explicit opt-in for their routes and
request budget. IMDS probes, AWS control-plane access, and the inventory
one-shot each require separate authorization outside this preflight.

The reviewed repository commit is
`6535a242042f6534e938c1c3e6ba9bee7a0a142a`, the main revision after PR #6.
Use the release owner's approved artifact manifest to establish how this
reviewed revision maps to the expected deployed commit and build. Record
whether the live build matches the reviewed SHA and the approved target.
Record an older build as a mismatch even if its source checkout is clean.

Review references include the [Phase 5.8.2 plan](phase-5.8.2-aws-verification-plan.md),
[inventory foundation](aws-inventory-foundation.md),
[API inventory wiring](../apps/api/src/aws/index.ts),
[inventory client](../apps/api/src/aws/inventory.ts),
[workload security](../infrastructure/aws/workload-security/README.md),
[Terraform IAM](../infrastructure/terraform/aws/iam.tf),
[Terraform host notes](../infrastructure/terraform/aws/README.md),
[service rollout and recovery](phase-6.10.3.7-runtime-reconciliation.md),
[queue metrics](phase-5.9.2-application-queue-metrics.md),
and [API readiness handler](../apps/api/src/controllers/health.controller.ts).

## Operator approval checklist

Complete this checklist in a restricted approval record before host access.
All fields below are pending operator and owner input.

| Approval field | What to record |
| --- | --- |
| Target EC2 validation host | Verified asset and trusted SSH host identity. |
| Authorized SSH operator | Named operator, approved access method and existing privileges. |
| Passive command list | Exact command IDs, approved arguments and execution identities. Start with the restricted systemd snapshot and UTC timestamp, then run the Git checks after confirming P1 prerequisites. |
| Reviewed release reference | Reviewed repository SHA and approved deployed artifact manifest. |
| Sanitized evidence destination | Access-controlled location and authorized readers. |
| Inspection window | UTC start and end. |
| Separate loopback authorization | Record explicit approval for each route, expected status and request budget, or mark the checks `BLOCKED`. |
| Explicit exclusions | Acknowledge the exclusions at the end of this runbook, including all metadata and AWS requests. |
| Stop conditions | Acknowledge the stop conditions and record the escalation owner. |
| Sign-off | Service and security owners and their approval reference. |

## Checklist and command classes

| Class | Initial preflight scope |
| --- | --- |
| Passive local read-only inspection | P1–P7 after approval of the host, identities and exact commands. |
| Local loopback health request | L1–L2 only with separate approval. HTTP checks can generate logs, metrics and dependency connections. |
| Active IMDS connectivity probe | Deferred. Passive policy evidence cannot establish reachability or IMDSv2 enforcement. |
| AWS API/control-plane access | Deferred. Review approved offline account/profile records before seeking separate access. |
| Mutating operation — prohibited | Includes firewall changes, service or container lifecycle commands, queue writes, migrations, builds, installs and deployment. |

Use a trusted operator shell without tracing or transcript capture of raw
data. Commands in each block share the class and identity stated below.
Verify executable provenance, use approved literals or quoted parameters,
and keep raw output in memory or a restricted operator view only where
expressly noted. Suppress diagnostics where they could disclose host details.
Run one command at a time and check its exit status before continuing. Use
a trusted Bash session with no tracing, debug hooks or exported capture
variables. Record only approved evidence. An error, missing prerequisite or unsupported
command is `UNKNOWN` or `BLOCKED`, never a pass. Use existing access.
Do not install tools or grant extra privileges for this procedure.

### P1 — UTC and release checkout

**Passive.** Release reader with access to the approved checkout. The date is
shareable. Git may return internal paths and commit IDs, so capture results
and publish only equality and clean/dirty verdicts. Use trusted checkout
configuration with no external fsmonitor driver.
Confirm that the checkout is complete, local and free of lazy-fetch
dependencies. Review checkout attributes, filters and submodule configuration
for external helpers. Block if these prerequisites cannot be established.

```bash
date -u +%Y-%m-%dT%H:%M:%SZ
checkout_sha=$(GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0 git --no-optional-locks \
  -C "$approved_checkout" rev-parse --verify HEAD 2>/dev/null)
checkout_status=$(GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0 git --no-optional-locks \
  -c core.fsmonitor=false -C "$approved_checkout" status --porcelain=v1 \
  --untracked-files=all --ignore-submodules=none 2>/dev/null)
```

Check each exit status before comparison. Require the approved deployed SHA
and empty status. Optional locks are disabled to avoid an index refresh
write. Ignored build files are covered by P3. Stop on commit mismatch, dirty
checkout, unknown checkout provenance or failed inspection. Use no fetch.

### P2 — Effective systemd units and live process identity

**Passive.** Host reader for unit queries, approved privileged reader if
process metadata access requires it. Compare selected properties privately.
Execution arguments, paths, and ownership can be sensitive. Capture output
without emitting raw values or using full unit dumps.

```bash
unit_view=$(systemctl show --no-pager -p LoadState -p ActiveState -p SubState \
  -p User -p Group -p MainPID -p InvocationID -p ExecMainStartTimestampMonotonic \
  -p ExecStart -p WorkingDirectory \
  -p EnvironmentFiles cloudpilot-api.service 2>/dev/null)
service_view=$(systemctl show --no-pager -p Id -p LoadState -p ActiveState -p SubState \
  -p User -p Group -p MainPID -p InvocationID -p ExecMainStartTimestampMonotonic \
  cloudpilot-web.service cloudpilot-worker.service 2>/dev/null)
api_pid=$(systemctl show --value -p MainPID cloudpilot-api.service 2>/dev/null)
```

After verifying `api_pid` is a positive decimal PID for the expected unit:

```bash
api_ids=$(ps -p "$api_pid" -o euid=,egid=,supgid= 2>/dev/null)
api_exe=$(readlink -- "/proc/$api_pid/exe" 2>/dev/null)
api_cwd=$(readlink -- "/proc/$api_pid/cwd" 2>/dev/null)
api_account=$(getent -s files passwd cloudpilot-api 2>/dev/null)
api_group=$(getent -s files group cloudpilot-api 2>/dev/null)
```

Compare effective UID and primary GID to the approved account and group's numeric
IDs from the approved local account record, and paths to the approved release
layout. The file-backed lookup avoids remote NSS. Confirm the units are active,
the configured identity and live process agree, and environment-file paths
are approved. A wrapper or service manager PID needs separately reviewed
evidence tying it to the actual API process. Compare invocation ID, PID and
monotonic start time before and after collecting live evidence. Stop on mismatch, deleted
executable, unexpected path, zero or changed PID, or missing evidence.

### P3 — Artifact and version provenance

**Passive.** Approved release reader. The release owner supplies a trusted
manifest with the deployed source SHA, build ID, hashes, application version,
Node version and workspace compatibility. For each pre-approved regular
file on the live release path, compare the captured digest to that record.

```bash
artifact_digest=$(sha256sum -- "$approved_artifact" 2>/dev/null)
artifact_mtime=$(stat -c '%Y' -- "$approved_artifact" 2>/dev/null)
api_start=$(ps -p "$api_pid" -o lstart= 2>/dev/null)
```

Include the actual compiled entry point and the build artifacts needed to
attest the API and its runtime dependencies. For web and worker use the
corresponding live-unit paths and manifest. Confirm the Node executable or
package build through the approved runtime record. Do not execute the
deployed binary to discover its version. Compare hashes, version and
compatibility in the restricted review and report verdicts only. A file
newer than the process or a switched release link may indicate a stale
artifact. Timestamps alone cannot attest loaded JavaScript. Require an
immutable release path or trusted startup/build evidence tying the running
process to those exact bytes. Stop on mismatch or missing provenance.

### P4 — Inventory flag and AWS override compliance

**Passive.** Use existing approved startup and launch attestations. This
plan proposes no host command for this check. A future targeted process audit
requires a privileged reader with explicit approval and a reviewed in-memory inspector bound to the
validated PID and existing release. It must never print process environment
bytes, keys beyond the approved list, values, diagnostics or exceptions.
It may report only fixed verdicts. No generic environment-dump command is
part of this plan.

Check the launch value of `AWS_INVENTORY_ENABLED` against the pinned API
parser. An explicit `false` or `0`, after the same trimming and case
normalization, is disabled. An absent or blank launch value alone is
insufficient. The API loads dotenv at import, and the Linux initial process
environment is not authoritative for later Node environment changes.
Use the reviewed release's configuration precedence and trustworthy
startup evidence to establish the actual disabled state. If approved
evidence cannot establish it, record `UNKNOWN`. Do not source environment
files or import application modules to resolve uncertainty.

Review only the names below and approve the allowlist against the deployed
SDK and lockfile before approving an inspector. Record only presence and
compliance verdicts.

| Configuration | Named inputs for review |
| --- | --- |
| Flag and region | `AWS_INVENTORY_ENABLED`, `AWS_INVENTORY_REGION` |
| Static credentials | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_SECURITY_TOKEN` |
| Profiles and shared configuration | `AWS_PROFILE`, `AWS_DEFAULT_PROFILE`, `AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE` |
| Web identity | `AWS_ROLE_ARN`, `AWS_ROLE_SESSION_NAME`, `AWS_WEB_IDENTITY_TOKEN_FILE` |
| Container credentials | `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, `AWS_CONTAINER_CREDENTIALS_FULL_URI`, `AWS_CONTAINER_AUTHORIZATION_TOKEN`, `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE` |
| Endpoints and metadata | `AWS_ENDPOINT_URL`, `AWS_ENDPOINT_URL_EC2`, `AWS_ENDPOINT_URL_STS`, `AWS_EC2_METADATA_DISABLED`, `AWS_EC2_METADATA_V1_DISABLED`, `AWS_EC2_METADATA_SERVICE_ENDPOINT`, `AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE` |
| Proxies | `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` and their lowercase forms |

The client uses explicit IMDS credentials with IMDSv1 fallback disabled
and ignores configured service endpoint URLs. Check effective
shared config and dotenv precedence only via separately reviewed restricted
evidence or approved verdict-only inspection. File paths alone do not prove
their contents. Stop on enabled inventory, unexpected provider or endpoint
configuration or uncertain runtime state. Mark runtime evidence `UNKNOWN`
if insufficient and any unapproved inspection `BLOCKED`.

### P5 — Metadata firewall and Docker paths

**Passive.** Authorized firewall reader for rules and host reader with
permission to see listener ownership. A Docker socket connection can start
the daemon through systemd, including if the daemon stops between a status
check and the connection. This preflight uses systemd and listener snapshots
without connecting to the Docker socket. Review only existing, approved
Docker evidence for topology and container health.
A privileged operator reviews captured rule lines in a restricted view
without recording rules, addresses, container IDs, or internal topology.

```bash
metadata_rules=$(nft --numeric list table inet cloudpilot_metadata 2>/dev/null)
forward_rules=$(iptables-save 2>/dev/null)
docker_unit=$(systemctl show --no-pager -p Id -p ActiveState -p SubState -p MainPID \
  -p InvocationID -p Requires -p After docker.service docker.socket \
  cloudpilot-metadata-early.service 2>/dev/null)
docker_socket=$(stat -c '%F %a %u %g' -- /var/run/docker.sock 2>/dev/null)
unix_listeners=$(ss -lxnp 2>/dev/null)
tcp_listeners=$(ss -ltnp 2>/dev/null)
```

For each approved workload, require a current snapshot from an approved
source covering network mode, live bridge membership, privileges, namespaces,
capabilities, devices and mounts. Keep any paths and topology in the
restricted view. If the snapshot is absent or stale, record `UNKNOWN`.
Any fresh Docker socket inspection falls outside the approved passive batch.

Compare hook order and effective rule order to the reviewed design. The
iptables snapshot uses no table-selection option, counter reset, or restore.
Review the relevant forwarding and NAT paths in memory. Require a reachable
`DOCKER-USER` jump and IPv4 metadata drop. Confirm nftables forward priority
`-300` and output priority `-10`. Mark the policy review uncertain if other
hooks, redirection, live bridge membership or proxy paths are unaccounted for.
Forwarding drops IPv4 and IPv6 metadata traffic. Host output allows only UID 0 and the
dedicated API UID for IPv4 metadata and drops IPv6 for all UIDs. Check the
existing Docker forwarding baseline, early firewall dependency, approved
bridge modes, and absence of host-network, privileged workloads, host
namespace sharing, unsafe capabilities, devices, host binds, Docker socket
mounts or unreviewed proxy paths. Expect a restricted root-owned Docker
socket and no Docker TCP listener. Verify
worker and web use distinct non-API identities using the named process checks
in P2 for their approved units. Expect Docker supplementary access only for
the worker among the three services. Treat that access as root-equivalent.
If another firewall backend or network
namespace is in use, stop pending scope review. Record policy conclusions as
passive evidence only, and actual IMDS connectivity as `BLOCKED` pending
separate approval. No firewall counters are reset and no test container is
launched.

### P6 — Existing database and Redis health

**Passive.** Authorized reader of existing container health evidence.
Use the approved actual container names. The repository Compose names are
`cloudpilot-postgres` and `cloudpilot-redis`. Require a fresh approved
snapshot showing each named container running and healthy. Keep container
IDs and start times private for the before/after comparison. Mark missing,
stale or inconclusive health evidence `UNKNOWN` and stop on unhealthy or
unavailable dependencies. This check uses no host command.

### P7 — Existing monitoring and deployment queue baseline

**Passive.** Approved monitoring reader. Review an existing, approved
dashboard snapshot or owner-provided aggregate evidence offline. No host
command or new scrape is proposed. Verify freshness, API and worker target
health, worker consumer availability, queue collection success and freshness, and deployment queue
backlog against an owner-approved baseline. Retained counts can be stale.
Missing metrics are unknown. Record only verdicts and freshness, with no
labels or deployment identifiers. Stop on degraded health or stale evidence.
Keep existing monitoring configuration and queue state untouched.

### L1 and L2 — Optional loopback smoke checks

**Local loopback health requests.** Ordinary approved host operator.
Use only after reviewing the installed release and confirming the ports
and routes locally. Repository service notes use API port 8000 and web port
3000. Approve each request and expected HTTP code in advance.

```bash
api_code=$(curl -q --noproxy '*' --proto '=http' --connect-timeout 2 --max-time 6 \
  --silent --output /dev/null --write-out '%{http_code}' \
  'http://127.0.0.1:8000/api/v1/health/ready' 2>/dev/null)
web_code=$(curl -q --noproxy '*' --proto '=http' --connect-timeout 2 --max-time 6 \
  --silent --output /dev/null --write-out '%{http_code}' \
  'http://127.0.0.1:3000/' 2>/dev/null)
```

No curl config, proxy, redirects, cookies, response bodies or retries.
Before any request, verify listener ownership using the restricted P5 TCP
listener snapshot and P2 live process evidence. Approve at most one request
per selected route per authorized snapshot.
Record an HTTP status and a verdict only. API readiness checks PostgreSQL
and Redis and can open a Redis connection. Confirm the web route has no
unapproved downstream effects on the reviewed deployed release. Expect API
200 and the approved web status. Stop on timeout, transport error or an
unexpected status. Skip any route whose behavior or approval is uncertain.

## Deferred account and profile review

The expected region is `ap-southeast-2` and proposed role/profile name is
`cloudpilot-dev-ec2-inventory`. The account owner establishes the expected
account and role privately from the organization account registry and approved
Terraform records. A separately authorized control-plane reviewer must
verify the live host/profile association, exact role and trust, inline and
attached policies, region condition, boundaries, organization controls and
applicable endpoint policies. Passive host evidence cannot establish those
facts. Verify IMDSv2 required, hop limit 1 and IPv6 disabled against the
live instance configuration. Compare effective access to the ten regional
EC2 Describe permissions in the reviewed policy and look for broader grants
or denies. Use separate authorization for simulation or runtime requests.
Do not use a future STS response as the source of expected identity.
The inventory module's STS identity check and bounded EC2 listing remain a
separate operation. The Effect and nested Zod advisory findings remain open.

## Evidence, stop conditions and approval gates

Record one access-controlled evidence row per check. Use UTC time, approval
reference, reviewed repository commit, command ID, verdict (`PASS`, `FAIL`,
`UNKNOWN`, `BLOCKED`), and a short sanitized reason and follow-up owner.
Include checkout and live build match, unit and process identity match,
inventory disabled and override compliance, firewall policy review and
deferred connectivity, API/web/worker/PostgreSQL/Redis health, and monitoring
and deployment queue baseline. Keep raw paths, process arguments, account
identifiers, configuration, credentials, tokens, logs and user data out of
the evidence.

| UTC | Approval reference | Reviewed SHA | Check | Verdict | Sanitized reason | Follow-up owner and approval |
| --- | --- | --- | --- | --- | --- | --- |
| `YYYY-MM-DDTHH:MM:SSZ` | Approved reference | `6535a242042f6534e938c1c3e6ba9bee7a0a142a` | One evidence item per row | `PASS` / `FAIL` / `UNKNOWN` / `BLOCKED` | Fixed verdict or short reason | Required for unresolved items |

Use `PASS` only for checks backed by current evidence, `FAIL` for observed
noncompliance, `UNKNOWN` for missing or inconclusive evidence and `BLOCKED`
for checks whose authorization or prerequisites are pending. Record preflight
start and end, and report each health check separately.

Before access, match the host to the approved asset record and trusted
access record. Resolve missing unit names, release paths, manifests,
container names, and baseline thresholds with the service owner.

Stop on missing approval, unexpected host or release, identity or PID drift,
enabled or uncertain inventory, unsafe output, unapproved overrides or
credentials, isolation mismatch, or degraded health. Preserve the sanitized
verdict and report it to the service owner. Do not repair or retry by
changing the host. Record any deferred checks as blocked and list their
separate approvals.

Before execution, the service and security owners approve the exact host,
operator, command list, release manifest, evidence destination and time
window. Approve optional loopback requests separately. After the authorized
session, recheck the same unit/process identity and existing health signals
within the approved scope and record whether the baseline stayed stable.
Compare unit invocations and daemon/container lifetimes using approved baseline
evidence, and review monitoring and queue freshness against the same thresholds.
Record any drift as observed and escalate to the service owner. A stopped
run or failed or unresolved in-scope check leaves the preflight incomplete.
A complete passive preflight still leaves live metadata and control-plane
evidence pending. The preflight grants no approval for a one-shot.

Explicit exclusions include SSH and host execution during preparation.
During the passive session, exclude Docker socket requests, AWS Console,
CLI and API access, IMDS probes, live STS and EC2 inventory operations,
credential retrieval, Terraform, IAM or profile changes, firewall changes,
service or container lifecycle changes, database or queue writes, migrations,
dependency installs, builds, deployment, and enabling inventory, monitoring
or recovery. Loopback checks require their own explicit authorization.
