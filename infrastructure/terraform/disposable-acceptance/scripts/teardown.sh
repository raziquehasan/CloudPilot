#!/usr/bin/env bash
# Tear down the disposable acceptance environment and verify
# zero residual billable resources. SAFE: every check is scoped
# to Project=CloudPilotDisposable — production carries no such tag.
#
# Usage: RUN_ID=<same-as-provision> ./teardown.sh [plan|destroy|verify]
set -euo pipefail
cd "$(dirname "$0")/.."

: "${RUN_ID:?set RUN_ID to the value used at provision time}"
ADMIN_CIDR="${ADMIN_CIDR:-0.0.0.0/32}"
EXPIRES_AT="${EXPIRES_AT:-$(date -u +%FT%TZ)}"
MODE="${1:-verify}"
VARS=(
  -var "run_id=${RUN_ID}"
  -var "admin_ipv4_cidr=${ADMIN_CIDR}"
  -var "expires_at=${EXPIRES_AT}"
)

case "$MODE" in
  plan)    terraform plan -destroy "${VARS[@]}" ;;
  destroy) terraform destroy "${VARS[@]}" ;;
  verify)  ./scripts/verify-clean.sh "$RUN_ID" ;;
  *) echo "usage: $0 [plan|destroy|verify]" >&2; exit 2 ;;
esac
