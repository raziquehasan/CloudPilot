#!/usr/bin/env bash
set -euo pipefail

[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }
src="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
[[ -x /usr/sbin/nft ]] || { echo 'Install nftables first.' >&2; exit 1; }
getent group docker >/dev/null || { echo 'Docker group is missing.' >&2; exit 1; }

for account in cloudpilot-api cloudpilot-web cloudpilot-worker; do
  if ! getent passwd "$account" >/dev/null; then
    useradd --system --user-group --no-create-home --home-dir /nonexistent \
      --shell /usr/sbin/nologin "$account"
  fi
  [[ "$(id -un "$account")" == "$account" && "$(id -u "$account")" != 0 &&
     "$(id -gn "$account")" == "$account" && "$(id -Gn "$account")" == "$account" &&
     "$(getent passwd "$account" | cut -d: -f7)" == /usr/sbin/nologin ]] ||
    { echo "Refusing unexpected identity or group membership for $account." >&2; exit 1; }
done

install -o root -g root -m 0755 "$src/apply-metadata-firewall.sh" /usr/local/sbin/cloudpilot-apply-metadata-firewall
install -o root -g root -m 0644 "$src/cloudpilot-metadata-early.service" /etc/systemd/system/
install -d -o root -g root -m 0755 /etc/cloudpilot
install -o root -g root -m 0644 "$src/workload-security.env" /etc/cloudpilot/
systemctl daemon-reload
systemctl enable cloudpilot-metadata-early.service
echo 'Templates installed. Start the metadata service and verify it before migrating workloads.'
