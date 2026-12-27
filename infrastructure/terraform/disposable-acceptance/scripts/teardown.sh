#!/usr/bin/env bash
# Tear down the disposable acceptance environment and verify
# zero residual billable resources. SAFE: every check is scoped
# to the run's tags — production carries no such tags.
#
# Uses ONLY the original provisioning inputs persisted by
# provision.sh (.acceptance-vars.env). It will NOT regenerate
# expires_at/admin_cidr, so destroy can never drift onto
# different resource arguments.
#
# Usage: ./teardown.sh [plan|destroy|verify]
set -euo pipefail
cd "$(dirname "$0")/.."

VARS_FILE=".acceptance-vars.env"
if [ ! -f "$VARS_FILE" ]; then
  echo "ERROR: $VARS_FILE not found — run provision.sh first." >&2
  echo "Refusing to guess teardown inputs." >&2
  exit 1
fi
. "$VARS_FILE"
: "${SAVED_RUN_ID:?corrupt $VARS_FILE}" "${SAVED_ADMIN_CIDR:?}" "${SAVED_EXPIRES_AT:?}"

MODE="${1:-verify}"
VARS=(
  -var "run_id=${SAVED_RUN_ID}"
  -var "admin_ipv4_cidr=${SAVED_ADMIN_CIDR}"
  -var "expires_at=${SAVED_EXPIRES_AT}"
)

case "$MODE" in
  plan)    terraform plan -destroy "${VARS[@]}" ;;
  destroy) terraform destroy "${VARS[@]}" ;;
  verify)  ./scripts/verify-clean.sh "$SAVED_RUN_ID" ;;
  *) echo "usage: $0 [plan|destroy|verify]" >&2; exit 2 ;;
esac
