#!/usr/bin/env bash
# Provision the disposable two-host acceptance environment.
# REQUIRES explicit owner approval before running.
#
# Usage:
#   RUN_ID=acc-$(date +%H%M) ADMIN_CIDR=<your-ip>/32 \
#   EXPIRES_HOURS=24 ./provision.sh [plan|apply]
#
# Defaults to `plan` — apply only after reviewing the plan output
# and confirming the cost estimate in README.md.
set -euo pipefail
cd "$(dirname "$0")/.."

: "${RUN_ID:?set RUN_ID (e.g. acc-1430)}"
: "${ADMIN_CIDR:?set ADMIN_CIDR to your public IPv4 /32}"
EXPIRES_HOURS="${EXPIRES_HOURS:-24}"
MODE="${1:-plan}"
EXPIRES_AT="$(date -u -d "+${EXPIRES_HOURS} hours" +%FT%TZ 2>/dev/null \
  || date -u -v+"${EXPIRES_HOURS}"H +%FT%TZ)"

VARS=(
  -var "run_id=${RUN_ID}"
  -var "admin_ipv4_cidr=${ADMIN_CIDR}"
  -var "expires_at=${EXPIRES_AT}"
)

echo "== Disposable acceptance ${MODE} =="
echo "run_id=${RUN_ID} expires_at=${EXPIRES_AT} mode=${MODE}"
case "$MODE" in
  plan)  terraform plan "${VARS[@]}" ;;
  apply) terraform apply "${VARS[@]}" ;;
  *) echo "usage: $0 [plan|apply]" >&2; exit 2 ;;
esac
