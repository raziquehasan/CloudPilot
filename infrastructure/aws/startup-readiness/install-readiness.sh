#!/usr/bin/env bash
set -euo pipefail

[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }
[[ $# == 5 || $# == 6 ]] || {
  echo 'Usage: install-readiness.sh RELEASE_ROOT NODE_EXECUTABLE API.service WEB.service WORKER.service [API_PORT]' >&2
  exit 1
}
root=$1 node=$2 api=$3 web=$4 worker=$5 port=${6:-8000}
src="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

# Restrict inputs before interpolating them into systemd and sed syntax.
path_pattern='^/[[:alnum:]_./-]+$'
[[ $root =~ $path_pattern && $node =~ $path_pattern && -f "$node" && -x "$node" ]] ||
  { echo 'Use an absolute release path and Node executable without spaces.' >&2; exit 1; }
[[ -f "$root/packages/database/package.json" && -f "$root/packages/queue/package.json" ]] ||
  { echo 'CloudPilot release manifests are missing.' >&2; exit 1; }
[[ $port =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) ||
  { echo 'Invalid API loopback port.' >&2; exit 1; }
[[ $api != "$web" && $api != "$worker" && $web != "$worker" ]] ||
  { echo 'Use distinct API, frontend, and worker units.' >&2; exit 1; }

for unit in "$api" "$web" "$worker"; do
  [[ $unit =~ ^[a-zA-Z0-9_.-]+\.service$ && $unit != -* ]] ||
    { echo 'Invalid service name.' >&2; exit 1; }
  [[ "$(systemctl show -p LoadState --value "$unit")" == loaded ]] ||
    { echo "Unit not loaded: $unit" >&2; exit 1; }
done

install -d -o root -g root -m 0755 /usr/local/libexec/cloudpilot
install -o root -g root -m 0644 "$src/readiness.mjs" /usr/local/libexec/cloudpilot/
staged="$(mktemp -d)"
trap 'rm -f -- "$staged/dependencies.conf" "$staged/web.conf"; rmdir -- "$staged"' EXIT

sed -e "s|@ROOT@|$root|g" -e "s|@NODE@|$node|g" "$src/dependencies.conf" > "$staged/dependencies.conf"
sed -e "s|@PORT@|$port|g" -e "s|@NODE@|$node|g" "$src/web.conf" > "$staged/web.conf"

for unit in "$api" "$web" "$worker"; do
  template=dependencies
  [[ $unit != "$web" ]] || template=web
  install -d -o root -g root -m 0755 "/etc/systemd/system/$unit.d"
  install -o root -g root -m 0644 "$staged/$template.conf" "/etc/systemd/system/$unit.d/95-cloudpilot-readiness.conf"
done
systemctl daemon-reload
echo 'Readiness drop-ins installed. Verify the units before staged activation.'
