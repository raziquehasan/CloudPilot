# CloudPilot infrastructure metrics collector

`@cloudpilot/infra-metrics` (`packages/infra-metrics`) runs on the isolated
execution backend (`ip-172-31-14-213`) where managed runtime containers live.
It serves loopback-only Prometheus listeners:

| Port | Content | Credential |
|---|---|---|
| 9470 | `cloudpilot_container_*` slotted metrics + `/internal/docker-observations` + `/internal/docker-history/{runtime}/{from}/{to}` | scrape token for `/metrics`; separate observation token for `/internal/*` |
| 9471 | `cloudpilot_postgres_*` (only when `postgres` config present) | scrape token |
| 9472 | `cloudpilot_redis_*` (only when `redis` config present) | scrape token |

## Inventory modes

- `"containers": "auto"` (production): discovers containers carrying the
  `cloudpilot.managed=true` Docker label, verifies full ownership labels and
  the canonical `cloudpilot-<project>-<deployment>-<attempt>` name, and
  assigns deterministic slots 1–8 by container name. New deployments are
  picked up within the resolver TTL (5s) with no restart and no inventory
  file provisioning.
- `"containers": [...]` (fixtures/tests): explicit static inventory validated
  once at startup; replacing it requires a process restart.

`postgres`/`redis` observer blocks are optional. The two-EC2 production
envelope has no approved network path from the backend to the control-plane
loopback PostgreSQL (127.0.0.1:5433) or Redis (127.0.0.1:6379), so the
production config omits them; those listeners simply do not start. Enabling
them later requires an approved private transport plus dedicated
least-privilege observer roles (16–256 char password, non-privileged user).

## Deployment (backend host)

```bash
# Build the single-file bundle on a workstation with the repo toolchain
npm run bundle -w @cloudpilot/infra-metrics
sha256sum packages/infra-metrics/dist/server.bundle.mjs   # record digest

# Install on ip-172-31-14-213
sudo useradd -r -s /usr/sbin/nologin -G docker -d /var/lib/cloudpilot-metrics cloudpilot-metrics
sudo install -d -m 750 -o root -g cloudpilot-metrics /opt/cloudpilot/infra-metrics /etc/cloudpilot/infra-metrics
sudo install -m 755 -o root -g root packages/infra-metrics/dist/server.bundle.mjs /opt/cloudpilot/infra-metrics/server.bundle.mjs
sudo install -m 640 -o root -g cloudpilot-metrics infrastructure/infra-metrics/config.json /etc/cloudpilot/infra-metrics/config.json
# tokens: 64 hex chars each, distinct files
openssl rand -hex 32 | sudo tee /etc/cloudpilot/infra-metrics/scrape.token
openssl rand -hex 32 | sudo tee /etc/cloudpilot/infra-metrics/observation.token
sudo chown root:cloudpilot-metrics /etc/cloudpilot/infra-metrics/*.token
sudo chmod 640 /etc/cloudpilot/infra-metrics/*.token
sudo install -m 644 infrastructure/infra-metrics/cloudpilot-infra-metrics.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now cloudpilot-infra-metrics
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9470/metrics   # expect 401
```

## Control-plane transport

The collector stays loopback-only on the backend. The API and worker reach it
through a dedicated SSH local-forward on the control plane
(`cloudpilot-metrics-tunnel.service`, same restricted `cloudpilot-tunnel`
account as the execution tunnel). The backend `sshd` Match block and the
account `authorized_keys` `permitopen` option must both list
`127.0.0.1:9470`:

- `/etc/ssh/sshd_config.d/90-cloudpilot-tunnel.conf`: `PermitOpen 127.0.0.1:18094 127.0.0.1:9470`
- `/var/lib/cloudpilot-tunnel/.ssh/authorized_keys`: add `permitopen="127.0.0.1:9470"`

API/worker configuration (applied at the coordinated release restart):

- `/etc/cloudpilot/monitoring/api.env` and `worker.env`:
  `CLOUDPILOT_INFRA_OBSERVATION_TOKEN_FILE=/etc/cloudpilot/monitoring/infra-observation.token`
- Token file: root-owned, `cloudpilot-api` group read plus ACL read for
  `cloudpilot-worker`; content is the backend `observation.token`.

Prometheus scraping (optional, for Grafana): the canonical job name is
`cloudpilot-containers` — use `infrastructure/monitoring/prometheus/infrastructure-targets.yml`,
which already declares it together with `cloudpilot-postgres` and
`cloudpilot-redis`. It uses `/run/secrets/cloudpilot_infra_scrape_token` and
mounts `infra-scrape.token` (backend `scrape.token`) in
`docker-compose.host.yml`. The retired `cloudpilot-infra-containers` job name
survives only as historical TSDB data; do not scrape under both names.

## Verification

```bash
# backend: real observation for a running deployment
curl -s -H "Authorization: Bearer $(sudo cat /etc/cloudpilot/infra-metrics/observation.token)" \
  http://127.0.0.1:9470/internal/docker-observations
# control plane: same via tunnel
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9470/internal/docker-observations  # 401
curl -s 'http://127.0.0.1:9090/api/v1/targets?state=active'   # cloudpilot-containers up
```

## Rollback

- Collector: `systemctl disable --now cloudpilot-infra-metrics` on the
  backend; remove the `cloudpilot-containers` Prometheus job and the
  metrics tunnel unit; unset `CLOUDPILOT_INFRA_OBSERVATION_TOKEN_FILE`.
- No database migration, no public listener, no container socket mounts.
- Deployment metrics then report `unavailable`/`identity_mismatch` — never
  fabricated zeros.
