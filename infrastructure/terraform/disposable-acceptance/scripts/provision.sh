#!/usr/bin/env bash
# Provision the disposable two-host acceptance environment.
# REQUIRES explicit owner approval before running `apply`.
#
# Usage:
#   RUN_ID=acc-$(date +%H%M) ADMIN_CIDR=<your-ip>/32 \
#   EXPIRES_HOURS=24 ./provision.sh [plan|apply]
#
# `apply` persists the exact provisioning inputs to
# .acceptance-vars.env (gitignored). teardown.sh refuses to run
# without that file, so destroy always uses the ORIGINAL inputs —
# never regenerated defaults.
set -euo pipefail
cd "$(dirname "$0")/.."

VARS_FILE=".acceptance-vars.env"

: "${RUN_ID:?set RUN_ID (e.g. acc-1430)}"
: "${ADMIN_CIDR:?set ADMIN_CIDR to your public IPv4 /32}"
EXPIRES_HOURS="${EXPIRES_HOURS:-24}"
MODE="${1:-plan}"
EXPIRES_AT="$(date -u -d "+${EXPIRES_HOURS} hours" +%FT%TZ 2>/dev/null \
  || date -u -v+"${EXPIRES_HOURS}"H +%FT%TZ)"

# Refuse to silently reuse/overwrite a different run's vars.
if [ -f "$VARS_FILE" ]; then
  . "$VARS_FILE"
  if [ "${SAVED_RUN_ID:-}" != "$RUN_ID" ]; then
    echo "ERROR: $VARS_FILE belongs to run '${SAVED_RUN_ID}'." >&2
    echo "Teardown that run first or remove the file deliberately." >&2
    exit 1
  fi
  EXPIRES_AT="${SAVED_EXPIRES_AT:?missing in $VARS_FILE}"
  ADMIN_CIDR="${SAVED_ADMIN_CIDR:?missing in $VARS_FILE}"
  echo "Reusing saved provisioning inputs from $VARS_FILE"
else
  cat > "$VARS_FILE" <<EOF
SAVED_RUN_ID=${RUN_ID}
SAVED_ADMIN_CIDR=${ADMIN_CIDR}
SAVED_EXPIRES_AT=${EXPIRES_AT}
EOF
  chmod 600 "$VARS_FILE"
fi

VARS=(
  -var "run_id=${RUN_ID}"
  -var "admin_ipv4_cidr=${ADMIN_CIDR}"
  -var "expires_at=${EXPIRES_AT}"
)

echo "== Disposable acceptance ${MODE} =="
echo "run_id=${RUN_ID} expires_at=${EXPIRES_AT} mode=${MODE}"
echo "vars file: $VARS_FILE (original inputs preserved)"
case "$MODE" in
  plan)  terraform plan "${VARS[@]}" ;;
  apply) terraform apply "${VARS[@]}" ;;
  *) echo "usage: $0 [plan|apply]" >&2; exit 2 ;;
esac
