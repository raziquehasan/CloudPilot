# Phase 7 — Independent Audit of PR #46

Audit of the merged dynamic repository authorization and
isolated-execution-contract implementation, plus the
Phase 7 remediation on `feat/isolated-execution-infrastructure`.

Severity: **C**ritical / **H**igh / **M**edium / **L**ow.

| ID | Sev | Area | Finding | Status |
| --- | --- | --- | --- | --- |
| A-01 | H | Worker `context-tar.ts` | Build-context tar included credential-shaped files (`.env*`, `.ssh`, `.aws`, `.git`, keys) and dependency caches; the isolated backend would receive tenant secrets. | **Fixed** — `PRIVATE_ENTRY` + cache-directory pruning applied before packing; `PRIVATE_ENTRY` exported from `build-context.ts`. |
| A-02 | H | Worker `context-tar.ts` | Packer emitted a spurious zero block after every directory/symlink/root entry; strict tar readers treat it as premature end-of-archive. | **Fixed** — spec-compliant archive (size-0 entries carry no data blocks). |
| A-03 | H | Worker `isolated-backend.ts` | `fetch` followed redirects by default — bearer token could leak to a redirected origin; JSON responses unbounded; no backend identity check. | **Fixed** — `redirect:"manual"`, bounded body reads, strict schemas, `ISOLATED_BACKEND_ID` pinning. |
| A-04 | M | API quota | `DEPLOYMENT_MAX_ACTIVE_PER_WORKSPACE` count raced under concurrent admissions. | **Fixed** — `pg_advisory_xact_lock` per workspace inside the admission transaction. |
| A-05 | M | Deploy flow | Dockerfile-less repos were permanently blocked: readiness required saved `dockerfilePath`/framework config while detection only ran inside the worker build path; frontend also required a saved config. | **Fixed** — new `POST /projects/:id/detect-framework` (GitHub metadata only, fills unset fields), readiness `autoConfigurable`, worker uses detected app root as build context, frontend allows auto-configurable repos. |
| A-06 | M | Generated plans | nginx-based generated plans could not run under the enforced read-only rootfs (temp paths/pid unwritable, cap-drop ALL broke chown). | **Fixed** — generated nginx conf redirects temp paths to tmpfs; `USER nginx`; tmpfs `/run`,`/var/tmp` added to managed container args (verified live on local Docker). |
| A-07 | M | Isolated backend | No actual backend service existed — only a client contract. | **Fixed (implementation)** — `apps/isolated-backend` implements the full contract; verified end-to-end on local Docker. Production provisioning remains blocked (zero-spend). |
| A-08 | L | Worker build | Detected `applicationRoot` could diverge from user `rootDirectory`, producing a context missing the generated Dockerfile. | **Fixed** — detected root is authoritative for context resolution when no explicit Dockerfile path is set. |
| A-09 | L | Backend contract | `/v1/images` inspection schema ambiguity on empty bodies. | **Fixed** — null-safe parsing. |

## Verified non-findings

- Authorization revalidation exists at admission, build
  and runtime boundaries; queue claims are not trusted.
- `authorizeRepositoryAccess` performs live GitHub
  installation/repository checks, not DB-status-only.
- Worker heartbeats only report `isolatedBuild`/
  `isolatedRuntime` after a real backend probe; readiness
  derives eligibility from live workers.
- Generated plans use pinned images, non-root where
  possible, deterministic installs, no secrets.
- Fixed-port binding remains gated to trusted-local +
  admin role.

## Remaining risks (documented, not defects)

- Real tenant isolation is unproven until the dedicated
  backend host is provisioned (see
  `docs/isolated-execution.md` §6).
- Public HTTPS routing for isolated runtimes needs
  staging validation.
- Artifact digests are best-effort for local image store.
