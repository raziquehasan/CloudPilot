# Phase 5.8.3B.3 independent verification and maintenance barrier

Production deployment remains **NO-GO**. The original release is
b41e226c7605e6431f2116c01ad250b690537789 and the staged release is
9bf5b11dfb0cbfa237466556a93929417064908a. Both pins remain unchanged.

| Evidence gate | Implementation and production disposition |
| --- | --- |
| release-provenance | Detached signature and complete staged-tree verification are implemented. Blocked until an independent matching manifest, platform, runtime and frontend input attestation, and original-release review exist. |
| effective-flags | Strict literal configuration diagnostic. Blocked until the actual environment, launcher and module-load-order inputs for both releases are independently established. |
| identity-permissions | Effective live PID and unit-source diagnostic plus kernel access checks for listed paths. Blocked pending comprehensive permission and sandbox review. |
| dependency-health | Systemd invocation diagnostics remain available. Blocked pending an authoritative current container health and continuity source. |
| metadata-firewall | Passive nftables rule and early Docker forwarding ordering diagnostics. Blocked pending topology and bypass analysis. |
| submission-barrier | Transactional admission prototype and rollout design. Blocked on a separately reviewed application and privilege rollout. |
| queue-drain | Phase B.2 observer supports collection after approval of the actual Redis target and barrier. Production observation pending. |
| database-outbox-drain | Phase B.2 observer supports collection after approval of the actual database and expected cohorts. Production observation pending. |
| recovery-drain | Phase B.2 observer supports collection after approval of the actual database and barrier. Production observation pending. |

The new verifier writes no release evidence JSON. Its pass and diagnostic
messages describe local checks. The B.2 collector remains responsible for
publishing the three drain gates with freshness, boot and invocation binding,
pinned revisions, scoped mode and atomic publication. The release script
continues to require all nine gates. Offline tests confer no approval to
install a barrier, inventory a live host, or deploy.

## Trusted release manifest

Use a disposable trusted Linux builder with the production-compatible
architecture, libc, Node, npm, native dependencies and optional packages.
Start with an independently authenticated checkout of the exact staged commit.
Use the lockfile and reviewed build/test pipeline and reproduce the complete
Next.js production build with approved equivalent build-time inputs. Reference
the approved frontend input set privately. Record an independently reviewed
builder image digest, actual Node/npm versions and immutable build and test
run references. Never sign a manifest derived only from the existing staged
tree. The verifier treats these provenance identifiers as signed claims whose
truth must be established by the signing pipeline.

The manifest inventories every entry except Git internals, including ignored
and untracked files, directory and file modes, complete compiled output,
runtime dependencies, lockfile, hashes and internal symlink destinations.
Git blobs are checked against the pinned commit, bypassing index assume-unchanged
and worktree status shortcuts. Symlinks must resolve inside the inventoried
tree, without crossing into Git internals. Unsupported Git entries, missing
artifacts and external links fail closed. Keep mutable cache paths and logs
outside the signed release tree, or freeze and reproduce them in the approved
build layout. Keep manifests and signatures in private storage outside the
tree because paths and hashes can reveal sensitive information.

Use a separately controlled RSA signing key, with the exact public-key
SHA-256 distributed through a trust channel independent of the artifact.
The verifier checks the fingerprint before asking OpenSSL to verify the
signature. A compromised signer or builder can sign incorrect provenance.
Verification requires a quiescent tree and trusted Git metadata. Review
external Git inputs, root path permissions, hardlinks and mount layout as
part of host staging. The inventory represents modes and contents, with
effective ownership and ACL checks handled separately.

Commands for the trusted builder and independent verifier. Supply only
reviewed absolute paths, keep the private key off the production host, and
use a trusted copy of the verifier outside the release tree.

```bash
umask 077
python3 -I "$verifier" manifest "$trusted_tree" "$private_provenance" > "$manifest"
openssl dgst -sha256 -sign "$offline_signing_key" -out "$signature" "$manifest"
python3 -I "$verifier" verify "$candidate_tree" "$manifest" "$signature" \
  "$trusted_public_key" "$independently_pinned_key_sha256"
```

The provenance JSON has exactly platform, node, npm, build, tests and
frontend_inputs string fields. Use private reference identifiers without
whitespace or secrets. After signature verification the verifier reconstructs
the manifest for the candidate and compares the entire inventory. An
environment-specific build whose inputs cannot be reproduced stays blocked.
Propose a separately reviewed staged rebuild on a trusted builder using the
same application commit, then verify the resulting artifact before staging.
Preserve and independently verify the original checkout and its approved OAuth
patch. Do not treat the staged manifest as evidence for that locally patched tree.

## Configuration and permissions

For each frozen tree, independently inspect effective systemd Environment
and EnvironmentFile order, manager/pass-through sources, UnsetEnvironment,
the compiled launch command, paths and module order. Existing values win over
dotenv, repository dotenv precedes app dotenv where the API/worker load both,
and package database initialization can occur before application configuration.
Queue schema defaults its prefix to cloudpilot. API consumes inventory and
recovery flags, worker consumes health monitoring and recovery flags. Use
the pinned loaders for any discrepancies. Launch wrappers, generated unit
files, credentials, specifiers, dynamic environment and module evaluation
need separate review. Never run an application, wrapper, or side-effecting
module merely to obtain a configuration verdict.

The diagnostic accepts a root-owned private 0600 JSON for one tree with keys
api, worker, database_api, database_worker and approved_repositories. Each
role is an object containing environment (literal assignment text), files
(and their contents in effective order), dotenv (contents in actual load
order), and unset (variable names). The last three fields are arrays of
strings. Include the actual independently resolved imported-package layers.
The diagnostic accepts only a conservative common literal assignment syntax.
Quoting, variable expansion, continuations, ambiguous URLs and unsupported
file syntax require an authoritative resolver. It checks pinned flag
coercions/defaults, trusted-local policies, repository sets and matching
database and Redis targets and prefixes. Independently compare the resulting
targets against the approved host scope privately. Equivalent aliases and
connection options require review. This is a consistency diagnostic and
does not establish that the submitted layers represent the actual launch.

The permissions diagnostic accepts a separate private 0600 root-owned JSON
with api, web and worker entries. Each contains unit (reviewed strings for
FragmentPath, DropInPaths, Requires, After and RequiresMountsFor) and extra
(absolute directories that must be readable, traversable and writable under
that identity). Use the authorized web cache and worker workspace/configuration
directories only. It checks actual MainPID UID/GID and cwd, systemd properties,
then runs kernel access checks using the observed supplementary groups. Kernel
checks reflect symlink traversal, ACLs and parent search permissions for the
listed paths. Review entire source and artifact inventories, writable parent
replacement paths, links and cache access by other identities, unit source
contents and mount namespaces independently. The worker Docker group can
exercise root-equivalent access. Ordinary kernel permissions do not constrain
that Docker capability. Any new production permission assessment needs approval.

```bash
sudo /usr/bin/python3 -I "$verifier" configuration-diagnostic "$private_config_plan"
sudo /usr/bin/python3 -I "$verifier" permissions-diagnostic "$private_permissions_plan"
```

For dependency health, use only an already-running approved telemetry source.
Require an authenticated, bounded verdict-only observation containing both
named containers' current health and references that prove their identities
and start times match the approved baseline. Bind to current boot and Docker
and both metadata service invocation IDs. Treat missing, stale or mismatched
data as NO-GO. No approved provider is shipped. Even an active Docker service
can stop between an inspection and a Docker socket connection. Avoid the socket.

For metadata, require the provisioned nftables table, exact chain directions,
priorities and ordered IPv4/IPv6 matches and service UID exceptions. The
iptables diagnostic supports only an unconditional early FORWARD jump and
first DOCKER-USER metadata drop. Other orderings need separate review. Review
the full hooks, effective NAT rules, alternate paths and proxy routes, Docker
bridge membership and privilege, host networking, network namespaces,
mount/capability access and UID assignments through a current approved passive
source. Unknown topology remains blocked. An active unit alone establishes
only service state.

## Durable maintenance barrier proposal

**Threat model.** Treat browser/direct HTTP clients, webhooks, internal
processes, scheduled jobs, shell sessions and tunnels as capable of submitting
during closure. Expect concurrent transactions, retries and requests accepted
before shutdown. Any principal allowed to write directly to workload tables or
Redis can bypass application admission. Host root and the Docker-capable
worker are trusted privileged principals. Review and account for their activity
throughout the maintenance window.

| Producer | Proposed enforcement |
| --- | --- |
| Frontend and direct API mutations | Deny mutation routes at the approved ingress and require the database admission transaction at workload creation. Keep loopback readiness available. |
| GitHub webhooks and other ingress producers | Apply the same admission transaction before acceptance and review retry handling. |
| Deployment, build, runtime, rollback and manual recovery submissions | Route every new acceptance through the same durable gate, including service-layer and internal callers. |
| SSH forwards, reverse tunnels and alternate listeners | Review all entry paths. Stop or isolate unauthorized access under the approved host procedure. Direct HTTP still reaches the durable gate. |
| Scripts, scheduled jobs and internal producers | Allow only reviewed callers through the admission path. Pause independent producers via their owners. |
| PostgreSQL and Redis direct writers | Inventory every credential and privileged identity. Remove bypassing write paths through a separately approved privilege rollout. Limit worker/publisher writes to already accepted work and explicitly reviewed drain operations. |

A singleton PostgreSQL row stores admission state. Every acceptance begins a
transaction, tries to acquire a shared transaction advisory lock on a
reserved application key, checks open state under a shared row lock, and
inserts durable work and its outbox event in the **same** transaction.
The owner takes the exclusive transaction advisory lock before updating
the row. Closure waits for admitted transactions to commit or abort.
An acceptance that cannot acquire the shared lock returns a retryable denial.
After closure commits, subsequent acceptances acquire the lock and see closed.
A row lock alone can admit additional shared lockers while an update waits,
as the initial disposable race test demonstrated. Use bounded
lock and statement deadlines. Treat timeout, unavailable state, rollback of
the close transaction, or producer inventory drift as unverified closure.
Re-read the committed row, audit the epoch and owner, verify route enforcement
and direct-write isolation, then collect drain observations. Do not queue newly
accepted work through direct Redis writes. Keep health, existing workers, outbox
and rollback access available.

The disposable prototype proves the advisory-lock and row-state protocol. Its test races
closure with an in-flight acceptance and shows why a direct database writer can
bypass the function. A future rollout needs separate review for schema and
privileges, every producer, publisher retries, monitoring, upgrade and rollback
compatibility, and application release requirements. The original and staged
pinned commits do not implement this protocol. The prototype must never be
applied to either production release.

The maintenance owner operates close and reopen, the database/Redis owners
verify direct-writer permissions, and the release owner signs off on both
drain snapshots. On a failed activation, retain closure and the operator
rollback path. Reopen only on separate authorization after restored health,
workload reconciliation and verification of all affected producer paths. A
rollback to software without durable admission requires independent effective
enforcement through restoration or remains NO-GO.

## Incident inventory and future sequence

In a separately authorized read-only session, arrange a private root-owned
0700 output directory outside both incident directories. The inventory utility
inspects only the two fixed paths under /var/lib, opens components relative to
directory descriptors without following symlinks, uses O_NOATIME, refuses
changed or crossing-device entries, records the requested metadata and hashes
regular files, and marks unexpected symlinks without printing their targets.
It creates a new 0600 inventory file exclusively and leaves the original
evidence bytes and metadata in place. Treat the inventory itself as private.

```bash
sudo /usr/bin/python3 -I "$verifier" inventory "$private_incident_inventory_path"
```

Assign incident and release owners and record approvals. Inventory and retain
both directories in place, verify restored unit sources and effective release
override absence, compare original and staged provenance, and verify worker
readiness and dependency continuity. Assess aggregate workload counts
separately from authorized record-level reconciliation with trusted relational
and audit evidence. Matching aggregates do not establish record-level
integrity. Retain the legacy transaction without conversion or any rollback
verification marker. Any future relocation requires separate approval and
verified retention. After closing the six gates, use the Phase B.2 drain
sequence with fresh evidence and obtain separate deployment and rollback
approval under the production runbook.
