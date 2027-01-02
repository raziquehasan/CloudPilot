# Production infrastructure monitoring activation and Redis ACL compatibility

This runbook covers the permanent repair of the two confirmed production
issues on the two-EC2 topology (control plane `ip-172-31-8-205`, isolated
backend `ip-172-31-14-213`):

1. **Redis submission sealing rejected the monitoring identity.** The retained
   sealing toolkit enforced an exact six-user inventory; production legitimately
   has a seventh user, `cloudpilot_metrics`. The toolkit now accepts an
   explicitly configured, exactly-contracted monitoring identity (see
   `docs/production-submission-containment.md`).
2. **Infrastructure monitoring could not run.** `packages/infra-metrics`
   required a Docker container inventory even for PostgreSQL/Redis-only
   deployments, the control-plane collector had no persistent installation,
   the deployed Prometheus configuration predated the canonical job names and
   was bind-mounted from an immutable release directory, and scrape
   credentials lacked a reviewed permission contract.

Nothing in this runbook authorizes reopening maintenance admission, rotating
credentials, restarting EC2 instances, or modifying live workloads. Every step
requires the approvals listed in §1.

## 1. Preconditions

- A **signed release** built from a commit containing this repair, with
  verified provenance (`cloudpilot-release-verify.py manifest`) and the
  independent security approval required by the release gate. The monitoring
  collector bundle must be built inside the materialized release tree:
  `npm run bundle -w @cloudpilot/infra-metrics` →
  `packages/infra-metrics/dist/server.bundle.mjs`; record its SHA-256.
- Verified database backup **and** a completed restore rehearsal.
- Approved disk headroom and a fresh authoritative drain observation.
- Verified firewall/observer scope; the existing authenticated SSH metrics
  tunnel (`cloudpilot-metrics-tunnel.service`, `127.0.0.1:9470`) is active.
- The outstanding exposed-application-credential remediation completed through
  its own approved procedure — this work does not treat it as resolved.
- Actual maintenance epoch and submission fence state re-verified at execution
  time; do not hardcode the checkpoint values.

## 2. Authenticated retained-toolkit upgrade (Redis ACL fix)

The toolkit installed at `/usr/local/libexec/cloudpilot/release-<tag>` belongs
to the previous signed commit and still rejects the seven-user inventory. The
upgrade path is the existing signed-release mechanism — **do not patch the
installed scripts**:

1. Materialize the new signed release exactly as for any application release
   (`cloudpilot-release-console-bundle.py materialize`). The release
   procedure copies `toolkit/infrastructure/aws/` **flat** into
   `/usr/local/libexec/cloudpilot/release-<new-tag>/`, so the fixed tools are
   `$TOOL/cloudpilot-submission-redis.py` and
   `$TOOL/cloudpilot-persona-redis-acl.py`; their checksums are covered by the
   release receipt. The monitoring installer and Prometheus lifecycle tool
   remain under `$MATERIALIZED/toolkit/infrastructure/` in the verified
   materialized tree (they are not part of the flat `$TOOL` copy).
2. Update `/etc/cloudpilot/submission-redis.json` to add the monitoring
   identity, preserving every existing field and password:

   ```json
   {"admin_url":"redis://redis-operator:<pw>@127.0.0.1:6379/0","observer":"<observer>","persona":"<persona-or-null>","queue_prefix":"cloudpilot","log_prefix":"cloudpilot:logs","metrics":"cloudpilot_metrics"}
   ```

   Omitting `"metrics"` keeps the exact six-user contract for installations
   without the monitoring identity.
3. With submissions still sealed, run the **new** toolkit's check first:

   ```bash
   sudo python3 -I /usr/local/libexec/cloudpilot/release-<new-tag>/cloudpilot-submission-redis.py \
     check sealed /etc/cloudpilot/submission-redis.json
   ```

   `check` verifies the exact inventory (default + administrator + api +
   worker + observer + persona + `cloudpilot_metrics`), the monitoring
   contract (`on`, optional `sanitize-payload`, one password, no `nopass`, no
   keys/channels/selectors, exactly `-@all` + the four sectioned `INFO`
   commands), and proves it with `ACL DRYRUN`. Any drift fails closed before
   mutation.
4. Run `apply sealed` (or `apply open` matching the current fence) only if
   `check` reports drift; it converges the monitoring user with
   `resetkeys`/`resetchannels`/`clearselectors` and re-verifies. `ACL SAVE`
   persists; the fingerprinted `.sha256` receipt covers open and sealed modes.
5. Keep the previous ACL file privately for incident recovery. A failed
   transition leaves Redis serving the last `ACL SAVE` state; re-run `check`
   to diagnose, then `apply` to converge — never hand-edit ACLs.

Rollback: the previous toolkit remains installed under its own release tag;
rolling back the application release restores its toolkit. The monitoring
user is simply not referenced by the older profile — but note the older
toolkit will again reject the seven-user inventory, so a rollback across this
boundary requires the same profile/toolkit pairing discipline as any release
rollback (verify which toolkit the rollback evidence path invokes).

## 3. Control-plane collector installation

On `ip-172-31-8-205`. The bundle is built inside the verified materialized
**application** tree (`$MATERIALIZED/application`, which carries the signed
lockfile and `node_modules`); the installer itself runs from the verified
materialized **toolkit** tree (`$MATERIALIZED/toolkit/infrastructure/`).
Record both absolute paths:

```bash
cd "$MATERIALIZED/application"
# Build once per verified release commit; record the digest.
npm run bundle -w @cloudpilot/infra-metrics
sha256sum packages/infra-metrics/dist/server.bundle.mjs

# Private config: postgres + redis credentials for cloudpilot_metrics,
# mode 0640 root:cloudpilot-infra-metrics. See config.example.json.
sudo "$MATERIALIZED/toolkit/infrastructure/infra-metrics-control/install.sh" \
    --bundle /path/to/server.bundle.mjs \
    --bundle-sha256 <recorded-sha256> \
    --config /path/to/private-config.json
```

The installer creates the unprivileged `cloudpilot-infra-metrics` account
(refuses `docker` group membership), stages `/etc/cloudpilot/infra-metrics-control/`
(`root:cloudpilot-infra-metrics` `0750`; `config.json`/`scrape.token` `0640`),
generates the scrape token once, installs
`cloudpilot-infra-metrics-control.service` and enables it at boot. The service
binds **only** the configured backends: PostgreSQL `127.0.0.1:9471`, Redis
`127.0.0.1:9472`. It never binds 9470 — that port remains the SSH tunnel to
the isolated backend's Docker collector. No Docker socket, no Docker group,
no observation endpoints.

`postgres`-only or `redis`-only `config.json` files are supported; the
collector binds only the configured ports and fails closed on malformed
inventory, weak credentials, or zero configured sources.

The scrape token in `scrape.token` is the same file mounted read-only into
Prometheus as the `cloudpilot_infra_scrape_token` secret — set
`CLOUDPILOT_INFRA_TOKEN_FILE` to its path in the monitoring Compose shell.
Do not rotate it as part of this procedure; credential rotation is a separate
approved change.

Verify:

```bash
sudo "$MATERIALIZED/toolkit/infrastructure/infra-metrics-control/install.sh" --verify-only
systemctl status cloudpilot-infra-metrics-control
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9471/metrics   # 401
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9472/metrics   # 401
curl -s -H "Authorization: Bearer $(sudo cat /etc/cloudpilot/infra-metrics-control/scrape.token)" \
    http://127.0.0.1:9471/metrics | grep cloudpilot_postgres_connections
curl -s -H "Authorization: Bearer $(sudo cat /etc/cloudpilot/infra-metrics-control/scrape.token)" \
    http://127.0.0.1:9472/metrics | grep cloudpilot_redis_memory_used_bytes
ss -ltn | grep -E '947[012]'   # all 127.0.0.1 only
```

## 4. Prometheus persistent configuration and canonical targets

Production currently mounts `prometheus.yml` from an immutable release
directory and the optional targets from release paths. Migrate once, under
the same approval:

1. Create the persistent config directory and populate it from the
   materialized toolkit's `infrastructure/monitoring/prometheus/` (run from
   `$MATERIALIZED/toolkit`):

   ```bash
   cd "$MATERIALIZED/toolkit/infrastructure/monitoring/prometheus"
   sudo install -d -m 0755 -o root -g root /etc/cloudpilot/monitoring/prometheus/optional
   sudo install -m 0644 prometheus.yml /etc/cloudpilot/monitoring/prometheus/prometheus.yml
   sudo install -m 0644 application-targets.yml /etc/cloudpilot/monitoring/prometheus/optional/application-targets.yml
   sudo install -m 0644 infrastructure-targets.yml /etc/cloudpilot/monitoring/prometheus/optional/infrastructure-targets.yml
   ```

   `infrastructure-targets.yml` already declares the canonical jobs
   `cloudpilot-containers` (:9470), `cloudpilot-postgres` (:9471),
   `cloudpilot-redis` (:9472). Ensure the deployed copy uses
   `job_name: cloudpilot-containers` — **not** the retired
   `cloudpilot-infra-containers`. Historical samples recorded under the old
   job name remain in the TSDB; the monitoring catalog's container value
   queries accept both job names while availability/freshness checks use only
   the canonical name, so history is preserved without double counting. Do
   not run both job names simultaneously.

2. Recreate Prometheus once with the persistent overlay **last** (run from
   `$MATERIALIZED/toolkit/infrastructure/monitoring`):

   ```bash
   cd "$MATERIALIZED/toolkit/infrastructure/monitoring"
   docker compose -f docker-compose.yml -f docker-compose.metrics.yml \
     -f docker-compose.infrastructure.yml -f docker-compose.persistent.yml \
     up -d --wait prometheus
   ```

   This is the single approved container replacement. The named volume
   `cloudpilot-monitoring_prometheus_data` is re-declared, never recreated;
   all TSDB history is preserved. Afterwards all config changes go through
   `prometheus-config.py` — never edit the release checkout or hand-mount
   files.

3. All future configuration changes use the lifecycle tool from the
   materialized toolkit:

   ```bash
   PC="$MATERIALIZED/toolkit/infrastructure/monitoring/prometheus-config.py"
   python3 "$PC" validate --candidate /path/to/candidate-config-dir
   python3 "$PC" deploy --config-dir /etc/cloudpilot/monitoring/prometheus \
     --candidate /path/to/candidate-config-dir
   python3 "$PC" verify --config-dir /etc/cloudpilot/monitoring/prometheus
   python3 "$PC" rollback --config-dir /etc/cloudpilot/monitoring/prometheus
   ```

   `deploy` validates with `promtool` (stub credentials), snapshots the live
   directory, installs atomically without replacing the bind-mounted inode,
   reloads via SIGHUP and verifies `/api/v1/status/config` reports exactly
   the intended job set — restoring the snapshot automatically on failure.
   `rollback` restores the retained snapshot the same way.

## 5. Monitoring acceptance

All of the following must hold before sign-off:

- `cloudpilot-infra-metrics-control.service` active/enabled; listeners on
  `127.0.0.1:9471`/`9472` only; 9470 still owned by the SSH tunnel; all six
  canonical jobs (`prometheus`, `cloudpilot-api`, `cloudpilot-worker`,
  `cloudpilot-containers`, `cloudpilot-postgres`, `cloudpilot-redis`) `up` in
  `/api/v1/targets`.
- `cloudpilot_infra_backend_up{backend=~"postgres|redis|docker"} == 1` with
  fresh `cloudpilot_infra_last_success_timestamp_seconds`.
- Real samples: `cloudpilot_postgres_connections`,
  `cloudpilot_postgres_database_size_bytes`,
  `cloudpilot_redis_memory_used_bytes`, `cloudpilot_redis_connected_clients`,
  `cloudpilot_container_*` for managed slots.
- Dashboard/API: PostgreSQL and Redis groups show live metrics, freshness and
  backend availability; missing data renders as unavailable — never a
  fabricated zero. `maxmemory=0` renders as "no configured limit".
- TSDB volume identity `cloudpilot-monitoring_prometheus_data` unchanged;
  pre-change samples still queryable.
- Unauthenticated scrape → 401; missing/invalid bearer → 401; observation
  endpoints absent on the control-plane collector.
- API, Web, Worker, nginx, PostgreSQL, Redis and the portfolio deployment
  health unchanged; maintenance admission remains CLOSED at the verified
  epoch.

## 6. Rollback

- **Collector**: `systemctl disable --now cloudpilot-infra-metrics-control`;
  remove the postgres/redis scrape jobs via `prometheus-config.py deploy`
  with a candidate lacking them. Dashboards report the backends unavailable.
- **Prometheus config**: `prometheus-config.py rollback` restores the
  snapshot; the pre-persistent compose command set keeps working because the
  release-tree files are untouched.
- **Redis ACL**: re-run the previous release tag's toolkit `check`/`apply`
  with its own profile, or restore the privately retained ACL file and
  `ACL LOAD` — only under the release rollback procedure's approval.
- Never `compose down --volumes`; never delete `prometheus_data`.

## 7. Failure handling

- `install.sh --verify-only` is the authoritative post-install check; it
  fails on non-loopback listeners, docker-group membership, missing units or
  unauthenticated scrape acceptance.
- A failed `prometheus-config.py deploy` auto-restores the snapshot and
  reloads; verify with `verify` afterwards.
- Partial collector startup cleans up every bound listener; a port collision
  fails startup without leaking ports or timers (covered by
  `packages/infra-metrics/test/server.test.mjs`).
- One backend failing does not fabricate the others: each source publishes
  `cloudpilot_infra_backend_up` independently.

## 8. Remaining limitations

- Disposable-environment rehearsal covers the collector lifecycle and the
  Prometheus config tool; the two-host production cutover itself requires the
  approvals above and has not been executed by this change.
- The legacy `cloudpilot-infra-containers` job name remains readable for
  historical container metrics only; new scrapes must use
  `cloudpilot-containers`.
- The exposed application credential remediation remains outstanding and is
  not addressed here.
