#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ $EUID -eq 0 && $# -eq 1 ]] || { echo 'Usage: sudo bash install-edge.sh WORKLOAD_DOMAIN|--remove' >&2; exit 2; }
exec 9>/run/lock/cloudpilot-workload-nginx.lock
flock -x 9
source_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
target=/etc/nginx/conf.d/cloudpilot-workloads.conf
backup="$(mktemp /etc/nginx/conf.d/.cloudpilot-workloads.backup.XXXXXXXX)"
candidate="$(mktemp /etc/nginx/conf.d/.cloudpilot-workloads.candidate.XXXXXXXX)"
trap 'rm -f -- "$backup" "$candidate"' EXIT
had_previous=false
if [[ -e "$target" ]]; then
  [[ -f "$target" && ! -L "$target" ]] || exit 1
  cp -p -- "$target" "$backup"
  had_previous=true
fi

if [[ "$1" == --remove ]]; then
  rm -f -- "$target"
else
  python3 - "$1" "$source_dir/../../nginx/workload-site.conf.template" "$candidate" <<'PY'
from pathlib import Path
import re
import sys

domain, source, target = sys.argv[1:]
labels = domain.split(".")
assert 1 < len(labels) and len(domain) <= 189
assert all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label) for label in labels)
assert re.fullmatch(r"[a-z]{2,}", labels[-1])
assert ".".join(labels[-2:]) != "getcloudpilot.in"
template = Path(source).read_text()
Path(target).write_text(template.replace("@WORKLOAD_DOMAIN@", domain)
                       .replace("@WORKLOAD_DOMAIN_REGEX@", domain.replace(".", r"\\.")))
PY
  install -m 0644 "$source_dir/cloudpilot-hosting.tmpfiles" /etc/tmpfiles.d/cloudpilot-hosting.conf
  systemd-tmpfiles --create /etc/tmpfiles.d/cloudpilot-hosting.conf
  chmod 0644 "$candidate"
  mv -fT -- "$candidate" "$target"
fi

if nginx -t && systemctl reload nginx; then
  exit 0
fi
if "$had_previous"; then
  mv -fT -- "$backup" "$target"
else
  rm -f -- "$target"
fi
nginx -t && systemctl reload nginx
echo 'Workload edge update failed. Restored the previous configuration.' >&2
exit 1
