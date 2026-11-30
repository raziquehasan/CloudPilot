#!/usr/bin/env bash
set -euo pipefail

[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }
[[ $# == 3 ]] || { echo 'Usage: install-identities.sh API.service WEB.service WORKER.service' >&2; exit 1; }
[[ "$1" != "$2" && "$1" != "$3" && "$2" != "$3" ]] ||
  { echo 'Specify three distinct service units.' >&2; exit 1; }
src="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
systemctl is-active --quiet cloudpilot-metadata-early.service
/usr/sbin/nft list table inet cloudpilot_metadata >/dev/null

for unit in "$@"; do
  [[ $unit =~ ^[a-zA-Z0-9_.-]+\.service$ && $unit != -* ]] ||
    { echo 'Invalid service name.' >&2; exit 1; }
  [[ "$(systemctl show --property=LoadState --value "$unit")" == loaded ]] ||
    { echo "Unit not loaded: $unit" >&2; exit 1; }
done

for role in api web worker; do
  unit=$1
  shift
  install -d -o root -g root -m 0755 "/etc/systemd/system/$unit.d"
  install -o root -g root -m 0644 "$src/$role-identity.conf" \
    "/etc/systemd/system/$unit.d/90-cloudpilot-identity.conf"
done

systemctl daemon-reload
echo 'Identity drop-ins installed. Use the staged service restart and readiness procedure.'
