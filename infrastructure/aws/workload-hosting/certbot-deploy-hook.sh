#!/bin/sh
set -eu
[ "${RENEWED_LINEAGE:-}" = /etc/letsencrypt/live/cloudpilot-workloads ] || exit 0
exec 9>/run/lock/cloudpilot-workload-nginx.lock
flock -x 9
nginx -t
systemctl reload nginx
