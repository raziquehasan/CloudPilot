# BuildKit CNI direct ingress guard

The installed **cloudpilot-workload-firewall.service** loads **/etc/cloudpilot/workload-firewall.nft**. Neither installed file is tracked in the current checkout. Its early forwarding hook applies to packets entering from a workload bridge. The dedicated guard covers traffic routed into the BuildKit CNI bridge from other interfaces, alongside the existing CNI **same-bridge** and Docker tenant policies.

The repository's general CNI template uses **buildkit0** and differs from production. This procedure targets **br-cp-bk-patch** specifically. Use the existing reviewed host-configuration pattern in the [workload-security runbook](../../aws/workload-security/README.md#roll-out-the-boot-compatibility-fix-to-an-installed-host). A protected PR, approved file digests, and separate production application approval are required. The general isolated-backend installer can replace other BuildKit settings.

The dedicated **inet cloudpilot_buildkit_ingress** table runs at forward priority **-20** before the existing workload and Docker/CNI hooks. It drops IPv4 and IPv6 packets routed to the BuildKit bridge from another interface, except established or related replies to builder-initiated flows. It preserves the existing path for host-originated traffic, builder egress and traffic on other bridges. The independent table survives Docker/CNI updates to their own tables. The BuildKit dependency waits for the guard at boot and checks the chain is present on each BuildKit start. The guard runs after the distribution nftables loader whenever that unit participates in boot. A global ruleset flush requires separate handling and re-verification.

## Apply only inside an approved window

Run from the reviewed checkout on the execution host. Verify all three source file digests against the approved record and confirm the current bridge, backend health, runtime inventory and firewall snapshot. Save evidence before installing anything.

~~~bash
set -euo pipefail
src=infrastructure/isolated-backend/firewall
rules=/etc/cloudpilot/buildkit-ingress.nft
unit=/etc/systemd/system/cloudpilot-buildkit-ingress.service
dropin=/etc/systemd/system/cloudpilot-buildkit-patched.service.d/30-cni-ingress.conf
test "$(hostname -s)" = "$APPROVED_EXECUTION_HOSTNAME"
ip link show dev br-cp-bk-patch >/dev/null
for path in "$rules" "$unit" "$dropin"; do
    sudo test ! -e "$path"
    sudo test ! -L "$path"
done
if sudo nft list table inet cloudpilot_buildkit_ingress >/dev/null 2>&1; then
    echo 'Reconcile the existing guard before a first installation.' >&2
    exit 1
fi
sudo nft -c -f "$src/cloudpilot-buildkit-ingress.nft"
backup=$(sudo mktemp -d /var/backups/cloudpilot-buildkit-ingress.XXXXXXXX)
printf 'Record the rollback evidence directory: %s\n' "$backup"
sudo bash -s -- "$backup" <<'BACKUP'
set -euo pipefail
umask 077
dir=$1
nft -nn list ruleset >"$dir/nftables.before.nft"
/usr/local/sbin/cloudpilot-firewall-snapshot --review >"$dir/firewall.before.txt"
sha256sum "$dir/firewall.before.txt" >"$dir/firewall.before.sha256"
systemctl cat cloudpilot-workload-firewall.service cloudpilot-buildkit-patched.service >"$dir/units.before.txt"
systemctl show docker.service cloudpilot-buildkit-patched.service cloudpilot-execution-backend-sealed.service -p MainPID -p InvocationID -p ActiveState >"$dir/service-state.before.txt"
cp --preserve=all /etc/cloudpilot/workload-firewall.nft "$dir/"
BACKUP
sudo install -o root -g root -m 0600 "$src/cloudpilot-buildkit-ingress.nft" "$rules"
sudo install -o root -g root -m 0644 "$src/cloudpilot-buildkit-ingress.service" "$unit"
sudo install -o root -g root -m 0644 "$src/30-cni-ingress.conf" "$dropin"
sudo systemd-analyze verify "$unit" /etc/systemd/system/cloudpilot-buildkit-patched.service
sudo systemctl daemon-reload
sudo systemctl start cloudpilot-buildkit-ingress.service
sudo systemctl enable cloudpilot-buildkit-ingress.service
sudo nft -nn list table inet cloudpilot_buildkit_ingress
systemctl show cloudpilot-buildkit-patched.service -p Requires -p After
~~~

Daemon reload updates the unit definitions. Starting the new oneshot applies only its table without restarting existing services. These are host configuration files. Any future application or backend artifacts built from a changed commit require their own review, build, signing and activation evidence. The existing staged candidate retains its original signatures and requires fresh firewall-dependent activation evidence.

## Validate

1. Require the disposable CI test to pass. It covers direct ingress from both external and other workload interfaces, IPv4 and IPv6, builder-initiated return traffic, an established flow, DNS and HTTPS transport ports, host-originated and unrelated forwarding, atomic reapply, a failed transaction and table-only rollback.
2. On the execution host, compare service invocation IDs and runtime inventory to the pre-change evidence. Verify the guard, BuildKit dependency, authenticated backend health, and existing customer routes. Use an approved trusted build on an existing permitted path to check DNS, outbound HTTPS and build completion. Keep Public Git admission within its existing guarded policy.
3. Regenerate the firewall snapshot and compare the digest with the pinned private SSH witness. Repeat AWS ingress, group membership, route, forwarding hook, listener and external reachability checks, then obtain fresh network-owner approval for the exact snapshot. Validate sustained protection on the next separately approved Docker and EC2 lifecycle test.

## Roll back a first installation

Use the recorded backup directory. Remove the startup dependency and reload systemd before stopping the new guard. Its unit has no stop-time action. Remove only its dedicated table and the three added files. Keep activation blocked until another reviewed correction passes the ingress gate.

~~~bash
set -euo pipefail
test -n "$backup"
sudo sha256sum -c "$backup/firewall.before.sha256"
sudo rm -f -- /etc/systemd/system/cloudpilot-buildkit-patched.service.d/30-cni-ingress.conf
sudo systemctl daemon-reload
if systemctl show cloudpilot-buildkit-patched.service -p Requires --value | grep -qw cloudpilot-buildkit-ingress.service; then
    echo 'BuildKit still requires the guard. Stop and reconcile.' >&2
    exit 1
fi
if sudo test -f /etc/systemd/system/cloudpilot-buildkit-ingress.service; then
    sudo systemctl disable --now cloudpilot-buildkit-ingress.service
fi
if sudo nft list table inet cloudpilot_buildkit_ingress >/dev/null 2>&1; then
    sudo nft delete table inet cloudpilot_buildkit_ingress
fi
sudo rm -f -- /etc/cloudpilot/buildkit-ingress.nft /etc/systemd/system/cloudpilot-buildkit-ingress.service
sudo systemctl daemon-reload
sudo nft list table inet cloudpilot_workload >/dev/null
sudo systemctl is-active docker.service cloudpilot-buildkit-patched.service cloudpilot-execution-backend-sealed.service
sudo /usr/local/sbin/cloudpilot-firewall-snapshot --digest
~~~

Compare the restored digest, service invocation IDs, and runtime inventory to the backup. The full ruleset dump is comparison evidence.
