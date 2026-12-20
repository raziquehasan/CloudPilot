# CloudPilot control-plane infrastructure metrics collector

`@cloudpilot/infra-metrics` (`packages/infra-metrics`) runs on the control
plane (`ip-172-31-8-205`) as the dedicated unprivileged systemd service
`cloudpilot-infra-metrics-control.service`. It serves loopback-only
Prometheus listeners for the infrastructure backends that live beside it:

| Port | Backend | Credential |
|---|---|---|
| 9471 | `cloudpilot_postgres_*` (only when `postgres` config present) | scrape token |
| 9472 | `cloudpilot_redis_*` (only when `redis` config present) | scrape token |

Port 9470 is **not** served by this unit. It remains owned by the existing
SSH metrics tunnel (`cloudpilot-metrics-tunnel.service`) that forwards the
isolated backend's Docker collector. The control-plane collector never
contacts Docker: it has no `containers` inventory, no Docker socket access
and no `docker` group membership.

## Security contract

- Dedicated service account `cloudpilot-infra-metrics` (created if absent;
  never added to the `docker` group — installation refuses otherwise).
- `/etc/cloudpilot/infra-metrics-control/` — `root:cloudpilot-infra-metrics`
  `0750`; `config.json` and `scrape.token` — `root:cloudpilot-infra-metrics`
  `0640`.
- PostgreSQL identity `cloudpilot_metrics`: `LOGIN`, `NOSUPERUSER`,
  `NOCREATEDB`, `NOCREATEROLE`, `NOREPLICATION`, `NOBYPASSRLS`, connection
  limit 3, zero application-table reads, read-only transaction defaults.
- Redis identity `cloudpilot_metrics`: `INFO server|clients|memory|stats`
  only; every other command denied (see the submission-containment runbook
  for the exact ACL contract enforced by `cloudpilot-submission-redis.py`).
- No observation token is configured on the control plane, so
  `/internal/docker-*` endpoints do not exist here.
- systemd hardening: `NoNewPrivileges`, `ProtectSystem=strict`,
  `ProtectHome`, `PrivateTmp`, `MemoryMax=256M`, `CPUQuota=50%`,
  `Restart=always` with a 5s delay, `TimeoutStopSec=15` for graceful
  SIGTERM shutdown.

## Installation

Run on the control plane as root. The bundle must be built from the verified
signed release commit (`npm run bundle -w @cloudpilot/infra-metrics` in the
materialized release tree) — record its SHA-256:

```bash
sudo infrastructure/infra-metrics-control/install.sh \
    --bundle /path/to/server.bundle.mjs \
    --bundle-sha256 <recorded-sha256> \
    --config /path/to/private-config.json
```

`--config` is optional after first install: without it an existing
`config.json` is preserved, or `config.example.json` is staged with
placeholder credentials that must be replaced before the service can
collect. `scrape.token` is generated once (`openssl rand -hex 32`) and never
rotated by this script. The same token file is mounted read-only into the
Prometheus container as the `cloudpilot_infra_scrape_token` secret.

The service follows the active authenticated release: re-run `install.sh`
with the bundle built from each newly verified release commit. The unit,
account, config directory and token persist across application upgrades.

## Verification

```bash
sudo infrastructure/infra-metrics-control/install.sh --verify-only
systemctl status cloudpilot-infra-metrics-control
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9471/metrics  # 401
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9472/metrics  # 401
curl -s -H "Authorization: Bearer $(sudo cat /etc/cloudpilot/infra-metrics-control/scrape.token)" \
    http://127.0.0.1:9471/metrics | grep cloudpilot_postgres_connections
curl -s -H "Authorization: Bearer $(sudo cat /etc/cloudpilot/infra-metrics-control/scrape.token)" \
    http://127.0.0.1:9472/metrics | grep cloudpilot_redis_memory_used_bytes
```

Prometheus targets `cloudpilot-postgres` and `cloudpilot-redis` in
`infrastructure/monitoring/prometheus/infrastructure-targets.yml` scrape
`host.docker.internal:9471`/`:9472`; `host.docker.internal` resolves to the
control-plane host loopback from the monitoring bridge.

## Rollback

`systemctl disable --now cloudpilot-infra-metrics-control` stops collection;
remove the `cloudpilot-postgres`/`cloudpilot-redis` scrape jobs via the
[Prometheus configuration lifecycle](../monitoring/README.md#persistent-configuration-lifecycle)
and dashboards report the backends as unavailable — never fabricated zeros.
No database migration, no public listener, no credential rotation.
