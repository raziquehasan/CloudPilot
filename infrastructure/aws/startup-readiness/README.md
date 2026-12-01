# Phase 6.10.3.8 production startup readiness

These drop-ins add pre-start gates to the existing Type=simple services.
They retain the existing User, Group, environment files, ExecStart, Docker
ordering, and Restart=on-failure policy. They add no unit dependency edges.

| Service | Readiness requirement | Gate deadline | systemd TimeoutStartSec |
| --- | --- | ---: | ---: |
| API and worker | PostgreSQL SELECT 1 and Redis PING succeed using their own service environment | 45 seconds | 60 seconds |
| Frontend | Loopback /api/v1/health/ready returns HTTP 200 and reports both dependencies healthy | 90 seconds | 105 seconds |

An attempt has a 4-second wall-clock deadline, including process startup and
cleanup. PostgreSQL and Redis checks run in parallel. Each probe uses the
release's existing drivers. Failed attempts wait 2 seconds before retrying.
Authentication or configuration errors fail immediately. Each attempt runs in
an isolated child process, which is terminated on timeout or cancellation.
Failures in ExecStartPre prevent ExecStart from running.

The drop-ins add a 15-second service restart delay and a burst limit of four
starts within 180 seconds. Once a unit has hit its start limit, correct the
cause and explicitly reset the failed state before starting it again.

Type=simple may report the service active as soon as its main process launches.
The worker still uses its existing bounded startup reconciliation to keep the
runtime consumer stopped until reconciliation succeeds. TimeoutStartSec bounds
systemd startup and does not replace the worker's own reconciliation deadline.

## Credentials and logs

DATABASE_URL and REDIS_URL must already be exported by the API and worker units
through their existing service configuration, generally root-owned
EnvironmentFile entries. The gate does not source project .env files. If the
existing application only loads values via dotenv, arrange the required
settings in its secured service environment before installing the gate. Keep
the existing URL and TLS options and verify the same configuration is used by
the service and the probe. Redis AUTH is performed by the driver where the URL
supplies credentials. PostgreSQL verifies the authenticated connection by
executing the query. The frontend requires neither URL.

The helper is installed root-owned. Keep the release's Node executable and
dependency files administrator-controlled and readable by the service
identities. Probe processes inherit their service environment and receive
only the fixed probe mode in argv. Child output and
raw errors are discarded. Logs contain the gate, attempt count, elapsed
milliseconds, and a fixed outcome. For example:

    {"event":"startup-readiness","gate":"dependencies","outcome":"ready","attempts":2,"elapsedMs":2517}

Common outcomes are postgres-unavailable, redis-unavailable, api-unavailable,
api-not-ready, api-invalid, attempt-timeout, postgres-auth, redis-auth, and
invalid-config. Parent exit statuses are 0 for ready, 11 or 12 for PostgreSQL
or Redis authentication/authorization failure, 64 for invalid configuration,
75 for overall deadline, and 130 for cancellation. Probe logs never include
URLs, credentials, or HTTP response bodies.

## Controlled installation and activation

Run from the approved CloudPilot release root on Ubuntu after review. Use the
actual service names and the absolute Node executable accessible to all
three identities. If the units use different binary locations, select a
service-readable copy of the same supported Node release. Builds must already
have installed their dependencies. The gate resolves direct dependencies
relative to the release path, so rerender the drop-ins when that path changes.
No dependency containers, AWS resources, or database migrations are involved.

```bash
release="$(pwd -P)"
src="$release/infrastructure/aws/startup-readiness"
api=cloudpilot-api.service
web=cloudpilot-web.service
worker=cloudpilot-worker.service
port=8000
read -rp 'Absolute Node executable used by CloudPilot: ' node

systemctl show "$api" "$web" "$worker" \
  -p LoadState -p Type -p User -p Group -p WorkingDirectory -p EnvironmentFiles -p Restart
sudo -u cloudpilot-api "$node" --version
sudo -u cloudpilot-web "$node" --version
sudo -u cloudpilot-worker "$node" --version
bash -n "$src/install-readiness.sh"
"$node" --test "$src/readiness.test.mjs"
```

Use the current unit environment files as-is when they already export the
required URLs. Do not dump service environments into a terminal or journal.
Verify Type=simple, Restart=on-failure, and the expected three identities.

Record a root-owned backup before installing. Pause new deployment submissions
and drain active jobs before application service restarts. Run the following
in the same shell and stop on any failure.

```bash
backup=$(sudo mktemp -d /var/backups/cloudpilot-readiness.XXXXXXXX)
printf 'Record rollback directory: %s\n' "$backup"
for unit in "$api" "$web" "$worker"; do
  target="/etc/systemd/system/$unit.d/95-cloudpilot-readiness.conf"
  if sudo test -f "$target"; then sudo cp -p -- "$target" "$backup/$unit.conf"; fi
done
helper=/usr/local/libexec/cloudpilot/readiness.mjs
if sudo test -f "$helper"; then sudo cp -p -- "$helper" "$backup/readiness.mjs"; fi

staging=$(sudo mktemp -d /root/cloudpilot-readiness.XXXXXXXX)
sudo install -o root -g root -m 0644 \
  "$src/install-readiness.sh" "$src/readiness.mjs" "$src/dependencies.conf" "$src/web.conf" "$staging/"
sudo bash "$staging/install-readiness.sh" "$release" "$node" "$api" "$web" "$worker" "$port"
sudo systemd-analyze verify "$api" "$web" "$worker"
systemctl show "$api" "$web" "$worker" \
  -p Type -p User -p Group -p After -p Requires -p TimeoutStartUSec -p RestartUSec
```

The installer reloads unit definitions without restarting services. Compare
identity and ordering with the preflight. Keep IAM, automatic recovery,
monitoring and alert evaluation disabled as before. Activate API first, then
frontend, then worker.

```bash
since=$(date --iso-8601=seconds)
sudo systemctl restart "$api"
sudo -u cloudpilot-web env CLOUDPILOT_READINESS_API_PORT="$port" \
  "$node" /usr/local/libexec/cloudpilot/readiness.mjs api
sudo systemctl restart "$web"
curl --noproxy '*' -fsS -o /dev/null --retry 10 --retry-connrefused \
  --retry-max-time 30 --max-time 5 http://127.0.0.1:3000/
sudo systemctl restart "$worker"
systemctl is-active "$api" "$web" "$worker"
sudo journalctl --since "$since" -u "$api" -u "$web" -u "$worker" --no-pager \
  --grep 'startup-readiness|Runtime reconciliation pass finished'
```

Use the configured frontend port if it differs. Require a new successful
startup-readiness event from all three units and a worker startup
reconciliation summary with complete=true before resuming submissions.
Check the existing deployed app's health without restarting or replacing it.
To recover a rate-limited unit after fixing its dependencies, run
sudo systemctl reset-failed UNIT and sudo systemctl start UNIT. Verify readiness
again. Do not reset the limit repeatedly while a failure persists.

## Rollback

Pause submissions and drain jobs. Set backup to the recorded directory if
using a new shell. Remove only the newly installed readiness drop-ins,
restoring any previous versions from backup. Restore the previous helper if
one existed. A helper with no referencing unit can remain installed.

```bash
: "${backup:?Set backup to the recorded rollback directory}"
for unit in "$api" "$web" "$worker"; do
  target="/etc/systemd/system/$unit.d/95-cloudpilot-readiness.conf"
  if sudo test -f "$backup/$unit.conf"; then
    sudo install -o root -g root -m 0644 "$backup/$unit.conf" "$target"
  else
    sudo rm -f -- "$target"
  fi
done
if sudo test -f "$backup/readiness.mjs"; then
  sudo install -o root -g root -m 0644 "$backup/readiness.mjs" /usr/local/libexec/cloudpilot/readiness.mjs
fi
sudo systemctl daemon-reload
sudo systemctl reset-failed "$api" "$web" "$worker"
sudo systemctl restart "$api"
sudo systemctl restart "$web"
sudo systemctl restart "$worker"
```

Verify the API readiness endpoint, frontend and worker startup reconciliation.
This rollback leaves service identities, the metadata firewall, Docker
workloads, and service environment files in place.
