# Infrastructure boot recovery

CloudPilot can recover an existing authorized isolated runtime after a verified Docker shutdown and a subsequent daemon generation. The worker uses the same scoped runtime lifecycle intent, durable dispatch outbox, execution lease and application hosting controller used by ordinary lifecycle operations. The feature defaults to disabled and requires a signed operational activation. The two EC2 instances remain the control plane and the isolated execution backend.

## Eligibility and recovery boundaries

- `desiredState` records the requested state independently of the observed runtime and deployment status. Deployment creation and successful settlement request `RUNNING`. Accepting a user stop records `STOPPED` in the same transaction as its durable lifecycle intent. The migration backfills explicit historical stops and successful explicit starts/restarts. Other historical rows begin with unknown desired state. A live ownership-verified runtime and its original deployment success audit can establish a baseline.
- The isolated host records its Linux boot ID and systemd Docker invocation ID. The pre-start hook marks the generation unavailable while the daemon is initializing. The Docker stop hook captures a bounded live managed cohort with immutable container IDs and exact Docker startup timestamps immediately before the daemon stops. The marker is persisted atomically in the backend state directory. The backend proves the current host boot ID and exposes the authenticated generation and per-container shutdown evidence. Backend process replacement and control-plane-only restart preserve the daemon generation.
- To qualify, the source generation must match the previous shutdown cohort, the container must have been running in that cohort with the persisted startup identity, and the actual exit must fall within the shutdown window (up to three minutes, before the subsequent daemon startup). A changed generation alone and an exit code alone cannot authorize execution. Evidence is intentionally limited to the immediately preceding observed shutdown. An abrupt daemon kill, unclean power loss, missing marker, stale cohort, or repeated infrastructure changes before settlement may require operator review. Never synthesize missing evidence.
- The runtime must belong to the latest eligible deployment attempt in its project/environment, with a matching successful build and resolved source commit. Before dispatch, the Worker verifies the GitHub App repository against its recorded installation through GitHub, or verifies the original public repository identity under the current Public Git policy. The Worker uses its service identity independently of user sessions. The scoped dispatch lock checks the verified repository and installation IDs against the current database records. Revoked sources enter review, and temporary verification failures defer recovery. Missing or foreign containers and images or changed network/security configuration fail closed. Recovery starts an existing immutable container only.
- Each pass is bounded by its configured deadline. The Worker processes runtime ID pages in order and verifies the full inventory before opening the runtime queue. An incomplete pass keeps the queue gated for a fresh attempt. Periodic reconciliation continues as startup dependencies and the backend become ready.
- The worker reserves a separate `boot` lifecycle action in the durable outbox. An old release cannot interpret it as a normal `start`. A single active intent per runtime, scoped row locks and the existing runtime execution lease serialize recovery and user lifecycle requests. A conflicting user stop receives the existing conflict response and can be submitted once the intent settles. An accepted stop clears its baseline and always excludes automatic boot recovery. Recovery also checks the current project under the existing project lock before dispatch, so new deployment admission cannot race the execution authorization check.
- Admission is checked before reservation and execution. The shared admission transaction lock covers the backend dispatch. Redis runtime-queue write access must be positively verified and the existing backend dispatch proxy must permit mutations. Missing database fence or uncertain state defers or blocks work. A closed admission can settle an observed interruption as `STOPPED` while retaining its eligibility evidence for a later open pass.
- Recovery uses at most three issuance attempts with the existing one-minute outbox redispatch lease. An `ISSUING` replay checks the precise original Docker startup before issuing a start; if a newer running startup is observed, the backend verifies the resulting identity without starting it again. A later exit after that startup requires review. Startup readiness is bounded by the runtime lease and configured readiness deadline.
- On recovery, observed runtime/deployment state is `STOPPED` until the backend verifies immutable image, ownership, network, sandbox settings, new Docker startup identity, actual published host port and TCP readiness. The fenced success transaction records the actual port, new readiness timestamp, generation and initial `STARTING` health generation. It clears stale route evidence. Existing preview rescheduling and HTTPS verification republish preview and stable hostnames. Metrics continue to come from the existing verified metrics sources.

## Activation with signed release evidence

1. Complete the acceptance matrix below on disposable infrastructure matching the production host topology. Obtain recorded operator approval for the exact signed release and infrastructure change. Follow [the Phase 6 release procedure](ec2-phase6-release-runbook.md) and [submission containment](production-submission-containment.md).
2. Stage the control-plane candidate and matching isolated-backend image and verify their signed manifests and release evidence. Keep the existing backend ID, state and image registry and network identity. Apply the additive migration `20261219100000_infrastructure_boot_recovery` through the signed migration runner. Verify the migration executor owns the runtime and lifecycle tables and lifecycle action enum before applying the migration. Verify role grants and the existing admission/fence triggers. The signed migration runner accepts only contiguous already-applied migration prefixes, verifies the exact target ledger after application, and checks the configured worker role can insert on the intent/outbox. The additional worker grants are `INSERT` on the two existing intent/outbox tables, with the existing submission guards still enforced.
3. Under operator approval, install the reviewed isolated-backend infrastructure files using `infrastructure/isolated-backend/install.sh`. This installs the systemd Docker drop-in and generation recorder and establishes the active invocation without restarting Docker. Verify the deployed file checksums with `verify.sh`. Confirm the backend's existing `STATE_ROOT` bind mount maps the host's `/var/lib/cloudpilot-isolated/state` into the backend. The root-owned mode-0644 marker must be visible to the backend, and the backend's `/proc/sys/kernel/random/boot_id` must match the host. Keep the Docker socket access limited to the existing isolated backend. No new mount into tenant containers is required.
4. Verify Docker's effective unit with `systemctl cat docker.service` and `systemctl show docker.service -p InvocationID -p ExecStop -p ExecStartPost`. Ensure the generation recorder runs before the daemon is terminated during a normal stop. The hook is observational and will not block a Docker lifecycle on failure. Verify there is a valid active marker, with the current boot and invocation, using the runtime-authenticated `GET /v1/containers/{immutableId}/boot-evidence`. Do not print the bearer token or copy the state files out of the host.
5. Keep `INFRASTRUCTURE_BOOT_RECOVERY_ENABLED=false` through the baseline signed cutover. To activate, include a root-owned mode-0600 `feature-activations.json` in the reviewed release inputs, bound to the exact signed release commit and authorization receipt, containing the worker assignment `{ "role": "worker", "flag": "INFRASTRUCTURE_BOOT_RECOVERY_ENABLED", "value": "true" }`. Set the matching effective flag in the worker service�s existing fingerprinted environment file before recording release evidence and have the signed verifier validate it. Keep `AUTO_RECOVERY_ENABLED=false` and preserve all Persona configuration. Activation requires `RUNTIME_ENABLED=true`, `RUNTIME_EXECUTOR=isolated`, pinned `ISOLATED_BACKEND_ID` and verified strong isolation, resource and network limitations.
6. Open the established maintenance barriers using the release procedure and allow the initial authoritative reconciliation to finish. Confirm eligible live applications have non-null desired state, generation and Docker startup evidence before relying on automatic recovery. A previously stopped runtime without historical evidence needs the separate operator procedure.

Read-only DB observations (use the approved scoped database observer):

```sql
SELECT id, status, "desiredState", "bootGeneration" IS NOT NULL AS baseline,
       "dockerStartedAt", "hostPort", "readyAt"
FROM deployment_runtime_instances
WHERE "workspaceId" = '<approved-workspace-uuid>'::uuid;

SELECT "runtimeInstanceId", state, "bootAttempts", "createdAt"
FROM runtime_lifecycle_intents
WHERE action::text = 'boot' AND "workspaceId" = '<approved-workspace-uuid>'::uuid;
```

Use the deployment API and dashboard to observe queued, issuing and review states. Audit actions `INFRASTRUCTURE_BOOT_RECOVERY_REQUESTED`, `INFRASTRUCTURE_BOOT_RECOVERY_SUCCEEDED` and `INFRASTRUCTURE_BOOT_RECOVERY_REVIEW` identify the affected runtime and intent. With deployment logs enabled, recovery records authorized dispatch, completion or review without logging tenant secrets.

## Disable and rollback

Use the separately approved feature rollback and maintenance procedure. Wait for boot intents to settle while admission is open, then close admission and allow already executing runtime operations to settle under the current signed release before sealing dispatch. If a queued boot intent or interrupted replay remains after closing admission, follow the approved maintenance procedure to reopen and settle it before closing again. Verify no unresolved lifecycle intent (`PENDING`, `ISSUING`, `REVIEW`), scheduled dispatch row or active execution lease remains using the existing release evidence gates. If work is unresolved, retain the current release and use the operator review procedure, verifying the actual container and intent outcome before settling through the authorized release tooling. Do not edit an observed state or mark an intent successful without identity and readiness proof.

Remove the approved boot flag assignment from the next fingerprinted release inputs and verify the worker effective value is false. Restore the previously approved control-plane and backend artifacts through the signed rollback runner. Retain the additive schema and its migration ledger. The previous worker ignores the new columns, and the distinct boot action and release drain gate protect older processors from boot dispatch. A subsequent activation must re-establish live baselines. The observational Docker hook can remain installed with recovery disabled, or be removed under a separate approved infrastructure rollback by restoring the previous systemd drop-in configuration and reloading systemd. A Docker restart is unnecessary for disabling recovery.

## Proposed in-place acceptance alternative

The [controlled in-place recovery acceptance proposal](in-place-recovery-acceptance.md)
describes a narrower acceptance path using the existing
production topology.

This alternative requires explicit release-specific owner
approval, independent review of residual risks, signed release
compatibility, verified backup and rollback readiness.

It does not constitute disposable acceptance or automatically
authorize production activation. The existing acceptance
requirement remains effective until the alternative is
formally approved.

Unsafe production fault injection remains prohibited.
Unexecuted acceptance cases must be recorded as NOT RUN.


## Disposable acceptance matrix

Run the following in an isolated clone of the two-host topology with dedicated PostgreSQL, Redis, Docker, backend identity and signed test release inputs. Use fixtures for two authorized tenants, one stopped tenant and one revoked installation. Record deployment/runtime/intent IDs, container image and startup identity, actual host ports, health generations, audit events and route verification before and after each fault. Never point the fault suite at production EC2 instances.

| Fault | Acceptance condition |
| --- | --- |
| Stop/start both test EC2 machines | Eligible retained containers start once, health generation changes, existing hostnames are verified with their actual ports |
| Isolated host reboot | Same recovery behavior while control plane remains running |
| Control-plane-only reboot | Generation unchanged, no new boot intent for running apps |
| Docker service restart | Invocation changes even if Linux boot ID is unchanged; eligible stopped cohort starts once |
| Backend service/container process restart | Generation unchanged; no boot action |
| User stop, ordinary application crash, revoked repo, superseded deployment | No boot start; stopped/failed observed status is accurate |
| Changed published port and stale route | Old evidence is rejected; verified new port and startup identity restore same hostnames |
| Duplicate passes and worker crash before/after dispatch | One durable intent; replay observes or issues the exact authorized effect, no second successful container start |
| Concurrent stop/restart/new deploy | Only authorized scoped operation wins; other requests conflict or are ineligible |
| Missing image/container or ownership/network/security mismatch | Review or failure with zero unsafe recreation |
| Closed admission, sealed DB fence, Redis denial, sealed backend proxy/offline | Zero new Docker starts; reopen and verify bounded recovery |
| Multi-tenant cohort | Concurrency stays within worker/runtime reconciliation limits; tenant boundaries intact |
| Persona/deployment/health/metrics regression | Existing signed release checks, dashboard and isolated deployments function with genuine observations |

The automated worker policy tests, PostgreSQL integration and backend fake-Docker tests exercise the state machine and security/barrier paths. The isolated-backend CI job also restarts Docker on a GitHub-hosted disposable runner and verifies the actual shutdown cohort, systemd invocation change and backend generation parser. The real two-host EC2 shutdown and host reboot, gVisor startup and public HTTPS promotion still require disposable topology acceptance before production activation.
