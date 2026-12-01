# Phase 6.10.3.4 AWS workload security

This rollout is for the existing Ubuntu 24.04 EC2 validation host. Keep the
Terraform inventory role disabled and automatic recovery disabled throughout.
Keep the installed Docker forwarding service and its `DOCKER-USER` metadata
rule as a second layer.

## Docker audit

- The managed runtime resolves a labeled, local bridge and creates containers
  by immutable image ID. It uses a fixed argument list, private IPC, the
  default private PID namespace, dropped capabilities, no-new-privileges, a
  read-only root filesystem, bounded tmpfs and resource limits, and loopback
  port publishing. Requests supply no raw Docker flags, devices, privileged
  mode, host namespaces, socket mounts, or host bind mounts. An image's
  declared `VOLUME` may still create a Docker-managed anonymous volume.
- On Linux, both executors use only `unix:///var/run/docker.sock`. Builds pin
  the Docker daemon's default BuildKit builder and check for the `docker`
  driver. Builds supply no `--allow`, SSH forwarding, named build contexts, or
  secret mounts. The Dockerfile validator rejects external frontends,
  host-network and insecure RUN flags, unapproved bind sources, and unknown
  RUN entitlements. The executor rejects the `BUILDKIT_SYNTAX` build argument.
- Build networking remains available for dependency downloads. The metadata
  firewall is therefore required for build workers as well as running
  applications. Use trusted base images and repositories. The validator
  does not inspect inherited image triggers or sandbox build commands.
- Host root is trusted. UID 0 and the dedicated API UID can access IPv4 IMDS,
  including child processes running under those identities. Root needs this
  access for Ubuntu cloud-init and hibinit-agent during boot. Docker group
  access is root-equivalent. A compromised worker, Docker group member, or
  malicious host administrator can bypass these controls. The worker's own
  UID is still denied direct metadata access. IMDSv2 and hop limit 1 remain
  additional controls. This shared host is for trusted workloads only.

## Prepare the maintenance window

Keep two SSH sessions open and establish an out-of-band EC2 console recovery
path. Pause new deployment submissions and let active jobs drain before
restarting application services. Retain the existing database volumes,
containers, network, unit configuration, and build release for rollback.
Review the worker release with these changes before deploying it.

From the approved checkout on Ubuntu, substitute the actual unit names if
they differ. The commands below never print service environment values.

```bash
api=cloudpilot-api.service
web=cloudpilot-web.service
worker=cloudpilot-worker.service
systemctl show "$api" "$web" "$worker" -p LoadState -p User -p Group -p WorkingDirectory -p EnvironmentFiles
sudo docker ps --format '{{.Names}} {{.Status}}'
sudo iptables -w -C DOCKER-USER -d 169.254.169.254/32 -j DROP
sudo systemctl cat docker.service docker.socket
sudo stat -c '%A %U:%G %n' /var/run/docker.sock
sudo ss -ltnp | grep dockerd || true
command -v nft || sudo apt-get install -y nftables
```

If the existing IPv4 rule uses a different match or target, inspect
`sudo iptables -w -S DOCKER-USER` and verify equivalent blocking before
continuing. Require a non-world-accessible root:docker socket and no Docker
TCP listener. Use a root-owned staging directory for the reviewed templates.

```bash
src=infrastructure/aws/workload-security
sudo install -d -o root -g root -m 0700 /root/cloudpilot-workload-security
sudo install -o root -g root -m 0644 \
  "$src/"*.sh "$src/"*.conf "$src/"*.service "$src/workload-security.env" \
  /root/cloudpilot-workload-security/
sudo bash /root/cloudpilot-workload-security/install-host.sh
sudo systemd-analyze verify cloudpilot-metadata-early.service docker.service docker.socket
sudo systemctl start cloudpilot-metadata-early.service
sudo systemctl is-active cloudpilot-metadata-early.service
sudo nft list table inet cloudpilot_metadata
systemctl show docker.service docker.socket -p Requires -p After
```

The install creates three service accounts and enables a oneshot service.
Both Docker units require it and start after it. The service installs a
separate nftables table atomically, without flushing Docker's firewall.
The forwarding hook drops both metadata addresses regardless of workload UID.
The output hook allows IPv4 IMDS from UID 0 and the API UID and drops IPv6
IMDS for everyone. Firewall
reloads that wipe the ruleset must be followed by a metadata service reload
and isolation re-verification before workloads resume.

## Move the application units

The drop-ins preserve the existing ExecStart, working directories, and
environment files. Before installing them, verify filesystem permissions
with `namei -l` and `sudo -u <identity> test -r <file>`. Give each identity
traverse access to necessary ancestors and read access to its built files
and executable dependencies. Grant writes only to required paths, such as
the worker's source workspace and the frontend's runtime cache. If Node or
npm is installed under ubuntu's private home, arrange a service-readable
installation at the same version and update the existing unit's executable
or PATH as needed. Keep deployment code and service units administrator
controlled.

Use targeted ACLs or provision separate application state paths. Back up
any ACLs before editing them. Keep the existing environment inputs in
root-owned service environment files. If a unit currently relies on dotenv
reading a private file, migrate its required values into its systemd
environment file without printing them. Keep Docker registry access, if
required, scoped to the worker's private `/var/lib/cloudpilot-worker/docker`
configuration. Leave Docker data and database volume ownership alone.

```bash
sudo bash /root/cloudpilot-workload-security/install-identities.sh "$api" "$web" "$worker"
sudo systemctl restart "$api"
curl --noproxy '*' --fail --silent --show-error http://127.0.0.1:8000/api/v1/health/ready
sudo systemctl restart "$web"
curl --noproxy '*' --fail --silent --show-error --output /dev/null http://127.0.0.1:3000/
sudo systemctl restart "$worker"
systemctl is-active "$api" "$web" "$worker"
for unit in "$api" "$web" "$worker"; do
  pid=$(systemctl show "$unit" -p MainPID --value)
  sudo ps -o pid,user,group,supgrp,comm -p "$pid"
done
pid=$(systemctl show "$worker" -p MainPID --value)
sudo grep -azx 'AUTO_RECOVERY_ENABLED=false' "/proc/$pid/environ" | tr '\000' '\n'
sudo docker ps --format '{{.Names}} {{.Status}}'
```

Use the actual local listener ports if configured differently. Verify worker
startup and queue readiness in its journal and confirm the existing
application's health endpoint. The worker's systemd process should be the
only service with Docker's supplementary group. After readiness checks,
remove ubuntu's direct Docker membership with
`sudo gpasswd -d ubuntu docker` and open a fresh SSH session to confirm sudo
still works. Existing login sessions retain their old group credentials
until they close. Root and authorized sudo administrators still have access.

## Prove metadata isolation and boot order

Run on Ubuntu after migration and again after a controlled reboot. This
requests only an IMDSv2 token and discards the response body. Keep the
inventory IAM role disabled. Root access restores metadata discovery for
cloud-init and hibinit-agent while the firewall is active early in boot.

```bash
probe=(curl --noproxy '*' --connect-timeout 2 --max-time 4 -s -o /dev/null -w '%{http_code}'
  -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60'
  http://169.254.169.254/latest/api/token)
for identity in root cloudpilot-api; do
  if ! status=$(sudo -u "$identity" "${probe[@]}") || [[ $status != 200 ]]; then
    echo "Expected HTTP 200 from IPv4 IMDS for $identity, got $status" >&2
    exit 1
  fi
done
for identity in cloudpilot-web cloudpilot-worker ubuntu; do
  if status=$(sudo -u "$identity" "${probe[@]}") || [[ $status != 000 ]]; then
    echo "Expected no HTTP response from IPv4 IMDS for $identity, got $status" >&2
    exit 1
  fi
done
sudo nft list table inet cloudpilot_metadata
```

Require successful root and API probes and an increase in the output drop
counter for denied identities. IPv6 IMDS must stay disabled in EC2 and the
IPv6 host-output drop rule must remain present. Confirm that a disposable probe on each managed bridge
and a BuildKit RUN probe cannot reach either metadata address. Run this
example with a locally approved Node image and the actual network name.

```bash
sudo docker network ls --filter label=cloudpilot.managed=true
read -rp 'Managed bridge name: ' network
test "$(sudo docker network inspect -f '{{.Driver}}/{{.Scope}}' "$network")" = bridge/local
image=node:22-alpine
sudo docker image inspect "$image" >/dev/null
probe_js='(async()=>{for(const host of ["169.254.169.254","[fd00:ec2::254]"]){try{await fetch("http://"+host+"/latest/api/token",{method:"PUT",headers:{"X-aws-ec2-metadata-token-ttl-seconds":"60"},signal:AbortSignal.timeout(3000)});process.exitCode=1}catch{}}})()'
sudo docker run --rm --pull never --network "$network" --cap-drop ALL \
  --security-opt no-new-privileges "$image" node -e "$probe_js"
printf 'FROM %s\nRUN node -e %s\n' "$image" "'$probe_js'" |
  sudo docker --host unix:///var/run/docker.sock buildx build --builder default \
    --network=default --no-cache -
sudo nft list table inet cloudpilot_metadata
```

Repeat for each managed bridge. Require the IPv4 forwarding drop counter to
increase, alongside the existing Docker rule check. IPv6 may have no route,
which also prevents access. Use the EC2 console recovery path and schedule
the reboot after the health checks. When authorized, run `sudo systemctl
reboot`, reconnect, and verify ordering with
`journalctl -b -u cloudpilot-metadata-early.service -u docker.service -u docker.socket --no-pager`.
Then repeat service readiness, deployed application health, firewall counter,
and both workload probes. Compare these boot diagnostics with the pre-change
baseline. Check that cloud-init and hibinit-agent no longer stall on metadata,
and that SSH and all CloudPilot services return normally.

```bash
systemd-analyze time
systemd-analyze blame | head -30
sudo cloud-init status --long
sudo journalctl -b --no-pager -u cloud-init-local.service -u cloud-init.service \
  -u cloud-init-main.service -u hibinit-agent.service -u cloudpilot-metadata-early.service
```

Record those checks before considering any future IAM activation.

## Roll out the boot compatibility fix to an installed host

Use this procedure for the script-only update. Keep SSH and EC2 console
access available. Run from the reviewed checkout. It leaves the existing
unit ordering, Docker service, and containers in place. The reload updates
only the CloudPilot nftables table in a single transaction.

```bash
src=infrastructure/aws/workload-security
bash "$src/test-metadata-firewall.sh"
sudo systemctl is-active cloudpilot-metadata-early.service
backup=$(sudo mktemp -d /var/backups/cloudpilot-metadata.XXXXXXXX)
sudo install -o root -g root -m 0755 /usr/local/sbin/cloudpilot-apply-metadata-firewall "$backup/firewall.sh"
printf 'Record this rollback directory: %s\n' "$backup"
sudo install -o root -g root -m 0755 "$src/apply-metadata-firewall.sh" /usr/local/sbin/cloudpilot-apply-metadata-firewall
sudo systemctl reload cloudpilot-metadata-early.service
sudo nft list table inet cloudpilot_metadata
systemctl show docker.service docker.socket -p Requires -p After
```

Stop on any failed command. Run the identity and workload probes before
scheduling a separately authorized reboot. If reload fails or the rules are
unexpected, restore the saved script and reload. Use the recorded backup
directory if this is a new shell.

```bash
: "${backup:?Set backup to the recorded rollback directory}"
sudo install -o root -g root -m 0755 "$backup/firewall.sh" /usr/local/sbin/cloudpilot-apply-metadata-firewall
sudo systemctl reload cloudpilot-metadata-early.service
sudo nft list table inet cloudpilot_metadata
```

This rollback keeps metadata filtering active. The previous script blocks
root metadata access again, so avoid rebooting with that version while
investigating.

## Rollback of the full host migration

Keep the previous Docker forwarding rule and firewall service active.
Remove the three new identity drop-ins, then restart only the application
units after restoring any required ACLs or previous worker release. Restore
ubuntu's direct Docker group membership only if the previous worker unit
needs it. Keep the early firewall active during identity rollback unless it
is itself the cause of the incident.

```bash
for unit in "$api" "$web" "$worker"; do
  sudo rm -f "/etc/systemd/system/$unit.d/90-cloudpilot-identity.conf"
done
# If the old worker service requires ubuntu's Docker membership:
sudo usermod -aG docker ubuntu
sudo systemctl daemon-reload
sudo systemctl restart "$api" "$web" "$worker"
```

If removing the early firewall is necessary during rollback, first verify
the old forwarding rule is still present and remove the Docker dependency
links before stopping the service. Stopping a still-required unit can stop
Docker. Leave IAM disabled.

```bash
sudo systemctl disable cloudpilot-metadata-early.service
sudo systemctl daemon-reload
systemctl show docker.service docker.socket -p Requires
# Proceed only after neither unit requires cloudpilot-metadata-early.service.
sudo systemctl stop cloudpilot-metadata-early.service
sudo nft delete table inet cloudpilot_metadata
```
