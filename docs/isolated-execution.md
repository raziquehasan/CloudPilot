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

GET    /v1/images/{ref}             (either token; managed only)
DELETE /v1/images/{ref}             (build token; managed only,
                                     refused while any container —
                                     running or stopped — uses the
                                     image; non-forced, noprune=1)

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
- Builds execute **exclusively** through the pinned
  BuildKit client (`buildctl` at
  `/opt/cloudpilot-secure-builder/v0.35.1/buildctl`)
  against the dedicated patched BuildKit daemon socket
  (`/run/cloudpilot-buildkit-patched/buildkitd.sock`) —
  never the Docker `/build` API and never a fallback
  runtime. `buildkit-args.ts` validates every argument
  (absolute paths, `linux/amd64` platform pin, image-tag
  grammar, Dockerfile path containment, build-arg keys,
  target grammar) before spawn; there is no shell.
- The build produces an OCI-layout docker-archive plus a
  BuildKit metadata file. The archive is verified by the
  **original EC2 Python verifier** (`verify-image-archive.py`,
  SHA256-verified evidence): OCI manifest/config/layer
  digest chain, diff_id verification with per-layer and
  total decompression limits, entry allow-listing (no
  symlinks/special files/duplicates/traversal), JSON
  duplicate-key rejection, and full content-set equality.
  `verified-artifact-stream.py` then re-verifies through a
  **sealed memfd snapshot** (`sealed-artifact.py` —
  reconstructed; see limitations) and streams the exact
  verified bytes to `POST /images/load` while
  `artifact-importer.ts` byte-counts/SHA-256-checks the
  upload, parses the load response for errors, and
  requires the imported image's immutable ID, OS/arch,
  tag and size to match the verified metadata before
  reporting success. This whole stage is gated by
  `VERIFIED_ARTIFACT_IMPORT_ENABLED` (default `false`
  → builds fail closed with `ARTIFACT_IMPORT_NOT_READY`).
- Build provenance is the verified manifest digest +
  immutable image ID, recorded in the managed-image
  registry — never mutable tags or caller metadata.
- Per-job workspace under `WORK_ROOT`, always removed in
  `finally` (success, failure, timeout, disconnect).
- Max 4 concurrent builds (`MAX_CONCURRENT_BUILDS`).

Containers:

- `Runtime: "runsc"` — every tenant container runs under
  gVisor; the runtime is fixed by the backend and is
  never caller-controlled. There is no runc fallback.
- `User: "1000:1000"` — non-root execution inside the
  sandbox.
- A read-only bind mount supplies `/etc/resolv.conf`
  from `/etc/cloudpilot/runtime/resolv.conf` on the
  backend host — tenant containers cannot rewrite
  resolver settings.
- `ReadonlyRootfs`, `CapDrop ALL`, `no-new-privileges`,
  `IpcMode private`, `Privileged false`, PID/memory/CPU
  (`NanoCpus`)/`MemorySwap` limits, json-file log rotation
  (10 MB × 3), `RestartPolicy no`.
- tmpfs `/tmp`, `/run`, `/var/tmp` (mode 1777) so
  non-root workloads can write pid/temp files.
- Each project uses a bridge named
  `<RUNTIME_NETWORK_PREFIX>-net-<lowercase-project-UUID>`.
  The worker sends project and workspace UUID labels on network
  creation and container attachment. The backend verifies the exact
  name, bridge driver, both scope labels, and its own
  `cloudpilot.managed` and `cloudpilot.backend` labels before using
  the Docker network ID. Caller labels cannot override backend
  provenance. A conflicting network returns HTTP 409 and stays untouched.
- Every container lifecycle endpoint (create, start,
  stop, restart, inspect, labels, logs, delete) first
  resolves the reference to the canonical container ID
  and requires BOTH `cloudpilot.managed=true` and
  `cloudpilot.backend=<BACKEND_ID>` labels on the
  daemon-side inspect — foreign containers are
  indistinguishable from absent ones.
- Dynamic host-port allocation (`HostPort "0"`) with the
  bound port read back from inspect; fixed ports only via
  the existing trusted-local authorization path.
- Image must already exist locally — verified by
  immutable image ID and managed-registry membership
  before create (see Image ownership below).
- Logs are demultiplexed and bounded; `follow` streams
  terminate on client disconnect.

### Image ownership (Phase 5C.2C.3)

The backend maintains a **managed-image registry** — a
durable JSON document at `STATE_ROOT/images.json`
(`cloudpilot-image-registry-v1`) recording every image ID
this backend built. Ownership is proven **only** by this
registry:

- Registration happens atomically after a successful
  verified BuildKit build + artifact import, keyed on
  the immutable `sha256:` image ID returned by the
  importer — never on tags, labels, Dockerfile metadata,
  or caller claims. The verified manifest digest is
  stored alongside (`manifestDigest`) and surfaced as
  the `digest` field of `GET /v1/images/{ref}`.
- The registry is written via temp-file + rename through
  a serialized writer and survives backend restarts. A
  corrupt file is quarantined (`images.json.corrupt-*`)
  and the backend starts with an empty registry —
  fail closed.
- `GET /v1/images/{ref}` and `DELETE /v1/images/{ref}`
  resolve any reference (tag, short/full ID) to its
  immutable ID and return `404` unless that ID is
  registered. Foreign images are indistinguishable from
  absent ones; spoofed `cloudpilot.*` labels have no
  effect.
- `DELETE` runs without `force` and with `noprune=1`
  (no parent-image pruning), pinned to the immutable
  ID, and is refused with `409 image_in_use` while any
  container — running **or stopped** — references the
  image (daemon `ancestor` filter, which also covers
  descendant images). Docker's own non-forced delete
  refusal is a second line of defense.
- `POST /v1/containers` resolves the caller-supplied
  `imageId`/`imageTag` to the immutable ID, requires
  registry membership, re-verifies inside a per-image
  lock, and creates the container with `Image` pinned
  to the resolved ID — mutable tags cannot be repointed
  between verification and creation.
- Backend-owned labels (`cloudpilot.managed`,
  `cloudpilot.image-id`) are applied **after** caller
  labels and cannot be overridden; the same ordering
  applies to network labels.
- Per-image async locks serialize build registration,
  container creation and image deletion so check-then-act
  sequences cannot interleave inside the backend.

**Not tenant authorization.** The registry is a
backend-internal provenance boundary between the
build-scoped and runtime-scoped tokens and the Docker
daemon. It does not authorize tenants; tenant-level
authorization remains in the control plane (worker +
API). Images present before this change (legacy) are
**not auto-adopted** — they are unmanaged and must be
rebuilt through `POST /v1/builds`.

**External mutation limitation.** Anything with direct
access to the host Docker socket (outside this process)
can create, retag, or delete images and containers
without updating the registry. The registry cannot
detect such mutations; the socket's filesystem
permissions are the boundary. On the dedicated host,
only the backend service user and Docker administrators
hold that access.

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
  BuildKit execution (mocked executor in tests) →
  verified artifact import → NDJSON result with
  `artifactType`/`imageId`/`imageDigest`/`imageSizeBytes`/
  `platform`. The earlier Docker-Desktop smoke test
  exercised the pre-BuildKit `/build` path; the secure
  pipeline itself has only been exercised through unit
  tests with injected fakes — it is NOT live-validated.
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
   host firewall blocks RFC1918/metadata egress). Mount
   persistent storage at `STATE_ROOT` — the image
   ownership registry must survive restarts and host
   reboots.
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
  store (`DOCKER_IMAGE_STORE`); the digest is now the
  **verified manifest digest** recorded at import, not a
  best-effort `RepoDigests` lookup. A registry (ECR)
  pull-through is a documented future improvement.
- The secure build toolchain is a deployment prerequisite,
  not bundled: `buildctl` v0.35.1 at
  `/opt/cloudpilot-secure-builder/v0.35.1/buildctl`, the
  patched BuildKit daemon socket
  `/run/cloudpilot-buildkit-patched/buildkitd.sock`,
  `python3` for the archive verifiers, and
  `/etc/cloudpilot/runtime/resolv.conf` for the read-only
  DNS mount. Observed binary SHA256 values (buildctl
  `8dcabb46…`, buildkitd `56fc3527…`) are deployment
  observations, **not** independently trusted upstream
  release checksums — provenance must be established
  during provisioning. Both BuildKit services are
  transient; persistent provisioning and reboot recovery
  are separate acceptance requirements. Until
  `VERIFIED_ARTIFACT_IMPORT_ENABLED=true` and the
  toolchain is verified, builds fail closed.
- **gVisor rootfs overlay must be disabled for BuildKit.**
  `runsc --overlay2` defaults to `root:self`, which keeps
  all container rootfs writes in a sandbox-local tmpfs
  overlay that is destroyed with the container and never
  reaches the host snapshot directory. BuildKit's native
  snapshotter requires `RUN`-step writes to propagate so
  the next step and the exported image observe them;
  with the default, `npm ci` appears to succeed but
  `node_modules` is empty in the following step
  (`vite: not found`). The daemon's
  `[worker.oci].binary` must therefore point to a wrapper
  that execs `runsc --overlay2=none "$@"` (deployed as
  `/opt/cloudpilot-secure-builder/patched-runtime-20261207/runsc-buildkit-wrapper.sh`).
- **Boot-order and CNI namespace health.** The backend
  container bind-mounts the daemon socket file; Docker
  auto-creates missing bind sources as directories, so
  `cloudpilot-execution-backend-sealed.service` carries an
  `ExecStartPre` that waits for a real socket before
  `docker start`, and `cloudpilot-buildkit-patched.service`
  carries an `ExecStartPre` that removes a stale socket
  directory. `cloudpilot-buildkit-health.timer` (every
  30 s) additionally verifies the socket and that every
  pooled CNI namespace older than 60 s has an IPv4
  address on `eth0`; a namespace left half-configured by
  an interrupted CNI `ADD` is poisoned (the netpool reuses
  it for all builds) and triggers a daemon restart.
- **Tag binding (canonical):** `verify-image-archive.py`
  validates the reference grammar, computes the canonical
  docker.io normalization (single-component →
  `docker.io/library/…`, namespaced → `docker.io/…`,
  explicit registry preserved), and requires
  `image.name` to equal it exactly — plus `RepoTags ==
  [tag]` and the index annotation binding. This accepts
  the worker's `cloudpilot/project-<uuid>:…` tags while
  rejecting registry/namespace/tag substitutions. The
  TypeScript layer (`buildkit-artifact.ts`) applies the
  identical canonical rule. Whether real BuildKit v0.35.1
  emits exactly these normalized names remains a **live
  acceptance blocker** — verified only against fixtures.
- Containers require a `runsc` (gVisor) runtime
  registered with the host Docker daemon; hosts without
  it cannot create tenant containers.
- The bundled `Dockerfile` for the backend image is
  provided but has not been built in CI; validate during
  staging.
- **Migration:** on first boot with image ownership
  enabled, all pre-existing Docker images are unmanaged.
  In-flight deployments built before the upgrade cannot
  create new containers from their images; they must be
  rebuilt. **Rollback:** reverting to a pre-ownership
  backend build restores the old (unrestricted) image
  endpoints; the `images.json` registry is ignored by old
  code and can be kept or removed. No database migration
  is involved.
- If `STATE_ROOT` is lost or corrupted, managed images
  become unmanaged (fail closed): running containers are
  unaffected, but new container creation and image
  deletion for those images fail until the images are
  rebuilt. The corrupt file is preserved as
  `images.json.corrupt-<timestamp>` for forensics.
- `sealed-artifact.py` is now the **SHA256-verified EC2
  original** (64dac914…) — sealed memfd snapshot with
  `O_NOFOLLOW`/`O_CLOEXEC`/`MFD_CLOEXEC`, `ARTIFACT_GREW`/
  `ARTIFACT_CHANGED` TOCTOU detection, mandatory seal
  verification and a 128 MiB bound. `verify-image-archive.py`
  carries one reviewed deviation from the transferred
  original: the `docker.io/library/`-only tag check was
  generalized to strict canonical-name handling so the
  worker's namespaced tags verify; all other logic is
  byte-identical.

## 11. Release packaging and control-plane integration

### Packaging

- The runtime image packages the three Python verifiers
  explicitly (`COPY --from=build ... src/*.py`) at
  `/app/apps/isolated-backend/src/` — the path resolved by
  `new URL("../src/verify-image-archive.py", import.meta.url)`
  from `apps/isolated-backend/dist/`. A build-time assertion
  running as the `node` user fails the image build if any
  verifier is absent, empty or unreadable, and verifies
  `python3` is executable.
- `npm run test:packaging -w @cloudpilot/isolated-backend`
  builds the image and asserts presence, non-empty content,
  readability as uid 1000 and SHA256 equality with the
  committed sources. It runs in CI (`isolated-backend` job).
- A fresh build from this Dockerfile already contained the
  verifiers; the EC2 image missing them was built from
  inputs that predated or excluded `src/*.py` (exact build
  provenance not captured). The explicit COPYs plus the
  assertion make any recurrence a loud build failure rather
  than a runtime `ENOENT`.

### Control-plane variables (worker)

| Variable | Purpose |
|---|---|
| `BUILD_EXECUTOR=isolated` | Route builds to the isolated backend |
| `ISOLATED_BUILD_BACKEND_URL` / `ISOLATED_BUILD_BACKEND_TOKEN` | Build-scoped API endpoint + bearer token |
| `RUNTIME_EXECUTOR=isolated` | Route container lifecycle to the isolated backend |
| `ISOLATED_RUNTIME_BACKEND_URL` / `ISOLATED_RUNTIME_BACKEND_TOKEN` | Runtime-scoped API endpoint + bearer token |
| `ISOLATED_BACKEND_ID` | Expected `backendId` advertised by `/healthz` |
| `ISOLATED_BACKEND_TIMEOUT_MS` / `ISOLATED_BACKEND_PROBE_TTL_MS` | Shared HTTP watchdog / capability probe cache TTL |
| `RUNTIME_NETWORK_PREFIX` | Project bridge name prefix. Set the same value on the backend. Both default to `cloudpilot`. |

The API service needs no executor variables — it only
enqueues jobs; executor selection is worker-side. Redis
queue contracts are unchanged.

### Build deadlines and settlement

The dashboard stores 30–3,600 integer seconds or null. A missing value
uses the worker's `BUILD_TIMEOUT_MS` (default 900,000 ms). The worker
looks up the setting within the deployment's workspace and project.
An out-of-range persisted value fails with `BUILD_POLICY_VIOLATION`.

The project deadline starts at build-engine entry and includes context
and Dockerfile validation, backend checks, context upload, BuildKit,
verified import and registration, image inspection, and final build
verification. The deadline uses a monotonic clock. Source download and
database settlement have outer queue budgets. The authenticated
`POST /v1/builds` HTTP watchdog uses the larger of the shared timeout
and the remaining engine budget. The caller's signal still applies the
earlier engine deadline. Probes and runtime endpoints use the shared
watchdog. After response headers, the backend writes a blank NDJSON
line every 15 seconds during silent execution. The heartbeat keeps an
idle HTTP reader connected and consumes no tenant log entry.

The backend caps BuildKit at the smaller of the requested execution
budget and its own `BUILD_TIMEOUT_MS`. Verified artifact import has a
separate 120-second backend cap and uses any time left under the worker
deadline. For example, a 600-second project budget with BuildKit taking
590 seconds leaves at most 10 seconds for upload, import, registration
and verification combined. Size the project budget for the full operation.

The build queue deadline is the larger of its shared queue setting and
`3,600,000 + SOURCE_DOWNLOAD_TIMEOUT_MS + 300,000` ms. The source
download allowance is conservative because initial downloads are handled
by the source queue. The remaining five minutes allow preparation and
fenced settlement outside the build engine. Build queue overrides are
bounded at 75 minutes. The BullMQ build lock uses 120 seconds with
renewal configured at 60 seconds. Database lease ownership remains
authoritative for writes and external execution.

The worker waits for exactly one newline-delimited terminal result or
error and a clean response end. A transport disconnect leaves the remote
outcome uncertain. After dispatch, reconcile the durable build record,
owned artifacts, and backend execution evidence before authorizing any
new build. A terminal build failure fails its queue delivery and creates
no runtime outbox event. A pre-dispatch transient failure can retry only
while both retry budgets and the database fence permit it.

### Network configuration during rollout

1. Read the worker's effective `RUNTIME_NETWORK_PREFIX`, the backend's
   effective `RUNTIME_NETWORK_PREFIX` or legacy `NETWORK_PREFIX`, and
   the names and scope labels of retained, database-referenced bridges.
   The control-plane release runner manages API, web, and worker units.
   Stage the dedicated backend through its approved release procedure.
2. Set the backend's new `RUNTIME_NETWORK_PREFIX` to the worker's exact
   prefix, including any existing trailing punctuation. Keep the worker
   prefix stable for retained runtimes. Remove the legacy backend setting
   when staging the canonical configuration. A legacy value such as
   `cp-tenant-` alone resolves to `cp-tenant`; explicit configuration
   is required if the worker previously used another prefix. Where both
   variables are present, conflicting values fail startup.
3. Drain build and runtime work before cutting over the backend, then
   start the paired worker after backend identity, capabilities and
   configuration have been checked. Reuse of a retained bridge requires
   matching management, backend, project and workspace labels. Record
   resources with missing or conflicting labels for operator review.
   The backend has no network deletion endpoint and the rollout requires
   no network renaming or pruning.
4. Use the approved immutable application SHA and verified backend image
   digest. Preserve the previous worker configuration, backend image,
   backend identity and durable image registry. The rollback backend
   prefix must accept the same retained names. Refresh the release and
   drain evidence before using the existing runner's rollback mode.

For a read-only inventory on the approved hosts, filter the effective
configuration to the deadline and network keys. The backend example
assumes the approved backend is deployed as a container.

```sh
worker_pid=$(systemctl show cloudpilot-worker.service --property=MainPID --value)
sudo sh -c 'tr "\000" "\n" < "/proc/$1/environ" | grep -E "^(RUNTIME_NETWORK_PREFIX|BUILD_TIMEOUT_MS|SOURCE_DOWNLOAD_TIMEOUT_MS|ISOLATED_BACKEND_TIMEOUT_MS)=" | sort' sh "$worker_pid"
sudo docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$ISOLATED_BACKEND_CONTAINER" |
  grep -E '^(RUNTIME_NETWORK_PREFIX|NETWORK_PREFIX|BUILD_TIMEOUT_MS|BACKEND_ID)='
sudo docker network inspect --format '{{.Name}} {{.Driver}} {{index .Labels "cloudpilot.managed"}} {{index .Labels "cloudpilot.backend"}} {{index .Labels "cloudpilot.projectId"}} {{index .Labels "cloudpilot.workspaceId"}}' "$APPROVED_NETWORK_NAME"
```

Use the existing Phase 6 runbook for the release runner, evidence scope,
and rollback commands. [EC2 Phase 6 runbook](ec2-phase6-release-runbook.md)

### Remote execution integration (implemented)

- `ISOLATED_RUNTIME_HOST` (new, required when
  `RUNTIME_EXECUTOR=isolated`) is the RFC1918 IPv4 address
  of the dedicated execution host. It is the only source of
  the remote endpoint — never tenant data, repository
  configuration, labels or backend response fields.
  Loopback, link-local/metadata (169.254.0.0/16) and public
  addresses are rejected by env validation.
- `ISOLATED_RUNTIME_PORT_MIN`/`MAX` (defaults 20000/60999,
  matching the Terraform tenant-port ingress range) bound
  every persisted `hostPort`: deploy inspection, explicit
  port requests, lifecycle restarts and hosting peer
  resolution all fail closed outside the range. Docker
  dynamic allocation (`hostPort=0`) is verified after
  inspect — it is never assumed to satisfy the range.
- Health monitoring, readiness probes and auto-recovery
  discovery accept the configured execution host in
  addition to loopback; local Docker mode remains
  loopback-only. Probes re-inspect the container after
  start/restart so changed published ports are picked up.
- The hosting gateway is executor-neutral:
  `RuntimeExecutor.inspectHostingPeer` resolves a verified
  `{address, port, startedAt, endpointId}` endpoint. For
  isolated runtimes this is the published host port on
  `ISOLATED_RUNTIME_HOST`, pinned by ownership labels,
  immutable image ID, running state and recorded port.
  Stopped, deleted, restarted or port-changed containers
  fail verification and routes re-provision safely.
- `worker.ts` admits the hosting gateway for any executor
  implementing `inspectHostingPeer`; isolated mode
  additionally requires `BUILD_EXECUTOR=isolated` so images
  are built on the same backend whose registry owns them.
  Repository approvals (`WORKLOAD_APPROVED_PROJECTS` ⊆
  `BUILD_TRUSTED_REPOSITORIES`) are unchanged in
  owner-pilot mode.

### Multi-tenant hosting mode (disabled by default)

`WORKLOAD_MULTI_TENANT_ENABLED=true` switches public
hosting from the static owner-pilot allowlist to dynamic
per-project authorization:

- **Eligibility** (`approvedHostingRuntime` /
  `hostingProjectEligible` in
  `packages/database/src/application-hosting.ts`): the
  project repository must be GitHub-connected through an
  ACTIVE installation, the source preparation must be READY
  with a resolved commit matching the deployment commit and
  the succeeded build's immutable `sha256:` image ID, and
  the runtime's `hostBindingAddress` must be a non-loopback
  RFC1918 address — proof the container executed on the
  dedicated isolated backend, never local Docker.
- **Worker admission**: the hosting gateway starts only
  when both executors are `isolated` and probe
  untrusted-grade capabilities (strong isolation +
  resource limits + network isolation all verified).
  Trusted-grade or unavailable backends fail closed.
- **API consistency**: readiness reports
  `isolatedExecutionEligible` (untrusted grade) and
  `trustedIsolatedEligible` (operator-policy grade)
  separately; `executionAvailable` requires the grade
  matching the repository's trust class. The hosting
  controller gates publish/promote on
  `hostingProjectEligible` and re-verifies the runtime via
  `approvedHostingRuntime` inside the transaction.
- **Unchanged invariants**: immutable commit/image
  identity, runtime ownership labels, generation and
  revision fencing, probe-token leases, endpoint
  re-verification before every proxied request, HTTPS +
  private-readiness probes, route withdrawal on runtime
  stop, failed-replacement protection, stable-promotion
  epochs, preview retention (5 per project / 7 days) and
  audit records all apply identically to multi-tenant
  routes. Local Docker behavior and owner-pilot approvals
  are preserved.

**Infrastructure gates that must be verified before
enabling `WORKLOAD_MULTI_TENANT_ENABLED` in production:**

1. The isolated backend must truthfully attest strong
   isolation (e.g. gVisor `--runtime=runsc` enforcement),
   resource limits and network isolation — the worker
   refuses to start the gateway otherwise. Do not
   falsify capability reporting.
2. Backend API bound to the private address with the
   security group restricted to the control plane; bearer
   tokens over TLS or an encrypted tunnel.
3. `WORKLOAD_DOMAIN` wildcard DNS + edge Nginx + ACME
   certificate coverage for `*.<domain>` verified.
4. Per-tenant quotas/rate limits reviewed for public
   multi-tenant exposure (API rate limiting, preview
   retention, connection caps in the gateway).
5. Staging acceptance: two workspaces, public + private
   repos, cross-tenant denial, revoked-installation
   denial, capability-degradation fail-closed, foreign
   container/image rejection, failed-redeploy preservation,
   route withdrawal on stop.

### Remaining deployment gates (infrastructure, not code)

1. **Backend reachability**: the candidate backend binds
   `127.0.0.1:18094` on the execution host. Bind it to the
   private address (or `0.0.0.0` behind the security
   group) and open the backend port from the control-plane
   SG only. Tenant app ports 20000–60999 are already
   permitted by the Terraform SG.
2. **Credential transport**: bearer tokens must traverse
   the private network over an authenticated encrypted
   channel (TLS or an SSH/WireGuard tunnel); plain HTTP on
   the VPC is not acceptable for production tokens.
3. Live end-to-end validation (real BuildKit build, gVisor
   run, health probe, gateway route, public HTTPS) remains
   a staging acceptance gate — unit tests use fakes.
