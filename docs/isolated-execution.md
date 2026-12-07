# CloudPilot — Isolated Execution Backend

Phase 7 implementation of the strongly isolated execution
boundary for untrusted repository workloads.

> **Status: IMPLEMENTED, NOT PROVISIONED.**
> The backend service, client contract, Terraform
> definitions and local verification are complete. No AWS
> infrastructure has been provisioned (zero-spend
> constraint). Arbitrary-repository execution remains
> gated until a dedicated backend host is deployed and
> verified. See "Activation checklist" below.

## 1. Architecture decision

| Option | Verdict |
| --- | --- |
| Ordinary Docker on the production control-plane host | **Rejected.** Shares kernel, daemon and host credentials with the control plane; does not meet the strong-isolation requirement for arbitrary tenant code. |
| Dedicated ephemeral EC2 per job | Rejected for cost/latency; a single dedicated backend host with per-job Docker isolation is simpler and sufficient at current scale. |
| Firecracker microVMs | Viable future upgrade; requires custom orchestration not justified yet. Documented as a scaling path. |
| **Dedicated EC2 host running `@cloudpilot/isolated-backend` + its own Docker daemon** | **Selected.** Separate kernel boundary from the control plane, reuses the existing `BuildExecutor`/`RuntimeExecutor` contracts, lowest operational complexity, fits the existing AWS environment. |

The backend is a Node.js/Express service
(`apps/isolated-backend`) that speaks the HTTP contract
implemented by the worker's
`IsolatedBuildExecutor`/`IsolatedRuntimeExecutor` and drives
the **local Docker Engine API on the dedicated host only**.

## 2. Trust model

- The control-plane worker holds two scoped bearer tokens:
  `ISOLATED_BUILD_BACKEND_TOKEN` (builds + image
  mutation/inspection) and `ISOLATED_RUNTIME_BACKEND_TOKEN`
  (networks, containers, runtime image verification).
- `ISOLATED_BACKEND_ID` pins the expected backend
  identity. `/healthz` must return the matching
  `backendId`; a substituted or rogue endpoint cannot claim
  capabilities.
- The worker never follows redirects and bounds all
  response sizes. Capability flags alone are never treated
  as proof — the worker re-probes with `bypassCache` before
  every build.
- The backend only advertises `strongIsolation` when the
  operator sets `DEDICATED_HOST=true`, and
  `networkIsolation` only when `EGRESS_RESTRICTED=true`.
  Both default to `false`, so an unattested backend fails
  closed and the worker reports it unavailable.

## 3. API contract

All endpoints require `Authorization: Bearer <token>`.

```
GET  /healthz
  -> { status:"ok", backendId, capabilities:{ strongIsolation,
       resourceLimits, networkIsolation, runtimeType } }

POST /v1/builds                     (build token)
  Headers: X-CloudPilot-Build: <json metadata>,
           Content-Type: application/x-tar
  Body: ustar build-context archive (bounded)
  -> application/x-ndjson:
     {"type":"log","stream":"stdout"|"stderr","data":...}
     {"type":"result","artifactType":"DOCKER_IMAGE_STORE",
      "imageId","imageDigest","imageSizeBytes","platform"}
     {"type":"error","code","message"}

GET    /v1/images/{ref}             (either token)
DELETE /v1/images/{ref}             (build token)

PUT  /v1/networks/{name}            (runtime token)
POST /v1/containers                 (runtime token)
GET  /v1/containers/{id}            (runtime token)
GET  /v1/containers/{id}/labels     (runtime token)
POST /v1/containers/{id}/start|stop|restart
DELETE /v1/containers/{id}
GET  /v1/containers/{id}/logs?maxBytes=&follow=&since=
```

## 4. Security enforcement on the backend

Builds:

- Archive streamed to disk under a hard byte cap, then
  extracted by a defensive ustar parser that rejects
  absolute paths, `..` traversal, device nodes, hard
  links, pax/GNU extensions and symlinks escaping the
  workspace — the control-plane packer is explicitly not
  a security boundary.
- `.env*`, `.ssh`, `.aws`, `.git`, credentials-shaped
  files and dependency caches are stripped from the
  packed context before upload (`PRIVATE_ENTRY` +
  cache-directory policy in `context-tar.ts`).
- Docker build runs with `rm=1 forcerm=1`, platform pin,
  validated build-arg keys, and a timeout; the NDJSON
  stream is bounded per record.
- Per-job workspace under `WORK_ROOT`, always removed in
  `finally` (success, failure, timeout, disconnect).
- Max 4 concurrent builds (`MAX_CONCURRENT_BUILDS`).

Containers:

- `ReadonlyRootfs`, `CapDrop ALL`, `no-new-privileges`,
  `IpcMode private`, `Privileged false`, PID/memory/CPU
  (`NanoCpus`)/`MemorySwap` limits, json-file log rotation
  (10 MB × 3), `RestartPolicy no`.
- tmpfs `/tmp`, `/run`, `/var/tmp` (mode 1777) so
  non-root workloads can write pid/temp files.
- Per-tenant bridge networks named `cp-tenant-*`; the
  backend rejects network names outside its prefix.
- Dynamic host-port allocation (`HostPort "0"`) with the
  bound port read back from inspect; fixed ports only via
  the existing trusted-local authorization path.
- Image must already exist locally (`--pull never`
  equivalent) — verified by immutable image ID before
  create.
- Logs are demultiplexed and bounded; `follow` streams
  terminate on client disconnect.

## 5. Infrastructure (Terraform, NOT applied)

`infrastructure/terraform/aws/isolated-execution/`:

- Dedicated `aws_instance` (default `t3.xlarge`,
  configurable) in the existing VPC/subnet.
- IMDSv2 required, `http_put_response_hop_limit = 1` so
  containers cannot reach the instance metadata service.
- Security group: backend API (8090) and tenant port
  range (20000–60999) reachable **only** from the
  control-plane security group; egress open for package
  registries.
- IAM instance profile: SSM Session Manager + CloudWatch
  agent + ECR pull on the backend repo only. No database,
  Redis, or control-plane credentials.
- ECR repository (immutable tags, scan on push) and
  CloudWatch log group.
- `user-data.sh.tftpl` installs Docker and creates the
  unprivileged `cloudpilot` service user.

Estimated cost (us-east/ap-southeast-2 on-demand, approx.):
`t3.xlarge` ≈ $0.17/hr ≈ **$120/month** always-on, plus
~$8/month for 100 GB gp3 and negligible ECR/CloudWatch.
A staging-appropriate smaller instance (`t3.large` ≈
$60/month) or scheduled stop/start for dev can reduce this.
**No resources have been created; apply requires owner
approval.**

## 6. Zero-additional-cost options evaluated

| Option | Assessment |
| --- | --- |
| Existing production EC2 as backend host | **Rejected.** Violates the dedicated-host requirement; tenant code would share the control-plane kernel/daemon. |
| Same-account second EC2 (Terraform above) | Correct architecture; costs ~$60–120/mo — blocked by the zero-spend constraint until owner approval. |
| Local dev Docker Desktop backend | Used for contract verification only. `DEDICATED_HOST=false`/`EGRESS_RESTRICTED=false` keep capabilities unadvertised, so the worker correctly refuses to treat it as strong isolation. |
| Existing free-tier eligible resources | The account has only $100 credits; no always-free EC2 exists. Documented blocker. |

**Current blocker:** real strong isolation for arbitrary
repositories requires the dedicated host above (or an
equivalent). Until then `isolatedExecutionEligible`
remains false in production and untrusted repositories
stay gated; trusted-local allowlisted workloads are
unaffected.

## 7. Local verification performed

Against Docker Desktop via the npipe socket
(`DOCKER_SOCKET=//./pipe/docker_engine`), with attestation
flags off:

- `GET /healthz` → `status ok`, `strongIsolation:false`,
  `networkIsolation:false` (correct fail-closed).
- `POST /v1/builds` with a generated-plan static site →
  real `docker build` streamed NDJSON → verified
  `imageId`/`imageDigest`/`imageSizeBytes`/`platform`.
- `PUT /v1/networks`, `POST /v1/containers` (read-only
  rootfs, cap-drop ALL, no-new-privileges, dynamic port)
  → `start` → HTTP 200 serving the site on the assigned
  host port → `logs`, `stop`, `DELETE` container and
  image all returned expected statuses.
- Unit tests: 12/12 (tar extraction adversarial cases,
  auth scoping, fail-closed health).

This verifies the **contract and generated-plan
viability**, not production isolation.

## 8. Activation checklist (owner-approved)

1. `terraform apply` in `infrastructure/terraform/aws/isolated-execution/`
   with real `vpc_id`/`subnet_id`/`control_plane_security_group_id`.
2. Build & push the backend image to the ECR repo; deploy
   with `BACKEND_ID`, `BUILD_TOKEN`, `RUNTIME_TOKEN`,
   `DEDICATED_HOST=true`, `EGRESS_RESTRICTED=true` (after
   host firewall blocks RFC1918/metadata egress).
3. Point worker env: `BUILD_EXECUTOR=isolated`,
   `RUNTIME_EXECUTOR=isolated`, backend URLs (HTTPS via
   control-plane ingress or private VPC endpoint), tokens,
   `ISOLATED_BACKEND_ID`.
4. Verify `deployment-readiness` reports
   `isolatedExecutionEligible=true`, then run the
   staging deployment matrix before enabling for tenants.

## 9. Known limitations

- Public HTTPS routing for isolated runtimes requires the
  control-plane ingress to reach backend host ports
  (security group already permits it); hostname/route
  registration is unchanged and must be validated in
  staging.
- `HOST_BIND_ADDRESS=0.0.0.0` on the backend relies on the
  security group for source restriction.
- Artifact storage is the backend's local Docker image
  store (`DOCKER_IMAGE_STORE`); digest is best-effort
  (`RepoDigests` may be null for local tags). A registry
  (ECR) pull-through is a documented future improvement.
- The bundled `Dockerfile` for the backend image is
  provided but has not been built in CI; validate during
  staging.
