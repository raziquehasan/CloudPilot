# CloudPilot isolated backend infrastructure

Version-controlled provisioning for the secure
BuildKit + gVisor + CNI stack on the isolated execution
host (`i-0872e23fb2ed9c4be`). This directory is the single
source of truth used by BOTH provisioning paths:

- **Fresh hosts** — Terraform `user-data` installs the OS
  prerequisites; the first signed release applies
  `install.sh` on the host.
- **Existing hosts** — the signed release process runs
  `install.sh` (idempotent) during infrastructure update.

`terraform apply` is never required for config changes and
`ignore_changes = [ami, user_data]` is preserved — instance
replacement is not part of this flow.

## Layout

| Path | Purpose |
| --- | --- |
| `versions.env` | Pinned BuildKit / runsc / CNI versions and paths |
| `runsc-buildkit-wrapper.sh` | `runsc --overlay2=none` wrapper for BuildKit workers |
| `etc/buildkitd.toml` | Daemon config: wrapper binary, `cniPoolSize = 1`, bounded parallelism |
| `cni/cloudpilot-buildkit.conflist` | CNI network for build containers |
| `bin/cloudpilot-ensure-buildkit-socket.sh` | ExecStartPre guard against stale socket paths |
| `bin/cloudpilot-buildkit-health.sh` | Race-safe watchdog (build-activity guard, cooldown, rate limit, fail-safe) |
| `systemd/` | `cloudpilot-buildkit-patched.service`, health service+timer, backend socket-readiness drop-in |
| `install.sh` | Idempotent installer (`--verify-only` supported) |
| `verify.sh` | Read-only verification of the whole stack |
| `collect-live-config.sh` | Owner-run read-only collector for live-state comparison |
| `test_infrastructure.py` | Static regression tests (CI-safe, no host needed) |

## Security invariants

- gVisor is retained for build containers; the wrapper only
  disables the rootfs overlay so BuildKit snapshots persist
  (`--overlay2=none`). Application workloads keep their
  existing runtime configuration.
- `cniPoolSize = 1` removes the CNI namespace pool init
  race; `maxParallelism = 2` stays compatible with it.
- The watchdog restarts ONLY `cloudpilot-buildkit-patched`.
  It skips when build workers are present, when state-dir
  writes are recent, during cooldown, or when the hourly
  restart budget is exhausted — and refuses to act when
  activity cannot be determined.
- No secrets in any file here; env files are never read for
  values by provisioning.

## Live-state reconciliation

Until `collect-live-config.sh` output has been compared
against these templates, treat the templates as the
INTENDED configuration, not verified production state.
Apply `install.sh` only after the diff is reviewed.

For the deployed production CNI bridge, see the separately approved
[BuildKit ingress firewall procedure](firewall/README.md).

## Rollback

`install.sh` only adds files/units. Rollback =
`systemctl disable --now cloudpilot-buildkit-health.timer`,
restore prior `buildkitd.toml`/wrapper from the previous
release bundle, `systemctl daemon-reload`. The sealed
backend drop-in is additive; removing the file restores
prior ordering.
