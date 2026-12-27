#!/usr/bin/env bash
# Provision the disposable two-host acceptance environment.
# REQUIRES explicit owner approval before running `apply`.
#
# Two-stage workflow — apply NEVER re-plans:
#   1. `plan`   → terraform plan -out=<run>.tfplan, then records a
#                 manifest (.acceptance-plan.env, mode 600) with the
#                 plan SHA-256, AWS account, region, resolved AMI,
#                 run_id, expiry, and exact variables.
#   2. `apply`  → verifies the saved plan is unmodified, unexpired,
#                 and matches the recorded account/region/AMI/vars,
#                 then runs `terraform apply <planfile>` on THAT plan.
#
# Usage:
#   RUN_ID=acc-$(date +%H%M) ADMIN_CIDR=<your-ip>/32 \
#   EXPIRES_HOURS=8 ./provision.sh [plan|apply|show-plan]
#
# `apply` persists the exact provisioning inputs to
# .acceptance-vars.env (gitignored). teardown.sh refuses to run
# without that file, so destroy always uses the ORIGINAL inputs —
# never regenerated defaults.
set -euo pipefail
cd "$(dirname "$0")/.."

VARS_FILE=".acceptance-vars.env"
PLAN_MANIFEST=".acceptance-plan.env"
MAX_PLAN_AGE_SECONDS="${MAX_PLAN_AGE_SECONDS:-3600}"
DEFAULT_EXPIRES_HOURS=8
MAX_EXPIRES_HOURS=24
ABSOLUTE_MAX_EXPIRES_HOURS=72

: "${RUN_ID:?set RUN_ID (e.g. acc-1430)}"
: "${ADMIN_CIDR:?set ADMIN_CIDR to your public IPv4 /32}"
command -v jq >/dev/null || { echo "ERROR: jq is required." >&2; exit 2; }
command -v sha256sum >/dev/null || { echo "ERROR: sha256sum is required." >&2; exit 2; }
command -v aws >/dev/null || { echo "ERROR: aws CLI is required." >&2; exit 2; }
EXPIRES_HOURS="${EXPIRES_HOURS:-$DEFAULT_EXPIRES_HOURS}"
MODE="${1:-plan}"

# --- expiry window enforcement -------------------------------------
# Default 8h, hard cap 24h. A longer window requires explicit
# EXTENDED_EXPIRY_APPROVED=1 and never exceeds 72h.
case "$EXPIRES_HOURS" in
  ''|*[!0-9]*) echo "ERROR: EXPIRES_HOURS must be an integer." >&2; exit 2 ;;
esac
if [ "$EXPIRES_HOURS" -lt 1 ] || [ "$EXPIRES_HOURS" -gt "$ABSOLUTE_MAX_EXPIRES_HOURS" ]; then
  echo "ERROR: EXPIRES_HOURS must be 1-${ABSOLUTE_MAX_EXPIRES_HOURS}." >&2
  exit 2
fi
if [ "$EXPIRES_HOURS" -gt "$MAX_EXPIRES_HOURS" ]; then
  EXTENDED_APPROVED="true"
else
  EXTENDED_APPROVED="false"
fi
if [ "$EXTENDED_APPROVED" = "true" ] && [ "${EXTENDED_EXPIRY_APPROVED:-0}" != "1" ]; then
  echo "ERROR: EXPIRES_HOURS=${EXPIRES_HOURS} exceeds the ${MAX_EXPIRES_HOURS}h cap." >&2
  echo "Set EXTENDED_EXPIRY_APPROVED=1 only with separate owner approval." >&2
  exit 2
fi

EXPIRES_AT="$(date -u -d "+${EXPIRES_HOURS} hours" +%FT%TZ 2>/dev/null \
  || date -u -v+"${EXPIRES_HOURS}"H +%FT%TZ)"
PLAN_FILE="acceptance-${RUN_ID}.tfplan"

# Optional AWS profile override — used by BOTH terraform (provider
# var) and the aws CLI calls below.
AWS_PROFILE="${AWS_PROFILE:-default}"
export AWS_PROFILE

VARS=(
  -var "run_id=${RUN_ID}"
  -var "admin_ipv4_cidr=${ADMIN_CIDR}"
  -var "expires_at=${EXPIRES_AT}"
  -var "aws_profile=${AWS_PROFILE}"
  -var "extended_expiry_approved=${EXTENDED_APPROVED}"
)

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
  # If the SAVED expiry is beyond the 24h standard window it was
  # necessarily approved when first planned (Terraform rejects
  # otherwise) — carry the flag forward so re-plans/destroys of
  # the same run still validate.
  expiry_epoch="$(date -u -d "$EXPIRES_AT" +%s 2>/dev/null || date -u -j -f "%Y-%m-%dT%H:%M:%SZ" "$EXPIRES_AT" +%s)"
  now_epoch="$(date -u +%s)"
  if [ $((expiry_epoch - now_epoch)) -gt 86400 ]; then
    EXTENDED_APPROVED="true"
  fi
  # Rebuild VARS with the SAVED (authoritative) values.
  VARS=(
    -var "run_id=${RUN_ID}"
    -var "admin_ipv4_cidr=${ADMIN_CIDR}"
    -var "expires_at=${EXPIRES_AT}"
    -var "aws_profile=${AWS_PROFILE}"
    -var "extended_expiry_approved=${EXTENDED_APPROVED}"
  )
  echo "Reusing saved provisioning inputs from $VARS_FILE"
else
  cat > "$VARS_FILE" <<EOF
SAVED_RUN_ID=${RUN_ID}
SAVED_ADMIN_CIDR=${ADMIN_CIDR}
SAVED_EXPIRES_AT=${EXPIRES_AT}
EOF
  chmod 600 "$VARS_FILE"
fi

# Extract the resolved AMI recorded in a saved plan (both instances
# share local.ami_id, so the control instance's value is canonical).
plan_ami() {
  terraform show -json "$1" 2>/dev/null \
    | jq -r '[.planned_values.root_module.resources[]
              | select(.address == "aws_instance.control")
              | .values.ami][0] // empty'
}

write_manifest() {
  local sha="$1" created="$2" account="$3" region="$4" ami="$5"
  cat > "$PLAN_MANIFEST" <<EOF
PLAN_FILE=${PLAN_FILE}
PLAN_SHA256=${sha}
PLAN_CREATED_EPOCH=${created}
AWS_ACCOUNT_ID=${account}
AWS_REGION=${region}
RESOLVED_AMI=${ami}
RUN_ID=${RUN_ID}
ADMIN_CIDR=${ADMIN_CIDR}
EXPIRES_AT=${EXPIRES_AT}
EOF
  chmod 600 "$PLAN_MANIFEST"
}

verify_saved_plan() {
  [ -f "$PLAN_FILE" ] || { echo "ERROR: saved plan $PLAN_FILE not found — run 'plan' first." >&2; exit 1; }
  [ -f "$PLAN_MANIFEST" ] || { echo "ERROR: plan manifest $PLAN_MANIFEST not found." >&2; exit 1; }
  . "$PLAN_MANIFEST"

  # 1. Plan file unmodified since manifest was written.
  local actual_sha
  actual_sha="$(sha256sum "$PLAN_FILE" | awk '{print $1}')"
  if [ "$actual_sha" != "${PLAN_SHA256:?}" ]; then
    echo "ERROR: plan file hash mismatch — plan was modified after review." >&2
    exit 1
  fi

  # 2. Plan not expired.
  local age=$(( $(date -u +%s) - ${PLAN_CREATED_EPOCH:?} ))
  if [ "$age" -lt 0 ] || [ "$age" -gt "$MAX_PLAN_AGE_SECONDS" ]; then
    echo "ERROR: saved plan is stale/expired (age ${age}s > ${MAX_PLAN_AGE_SECONDS}s) — re-run 'plan'." >&2
    exit 1
  fi

  # 3. Manifest matches the authoritative saved inputs.
  for pair in "RUN_ID:${SAVED_RUN_ID}" "ADMIN_CIDR:${SAVED_ADMIN_CIDR}" \
              "EXPIRES_AT:${SAVED_EXPIRES_AT}" "PLAN_FILE:${PLAN_FILE}"; do
    local key="${pair%%:*}" val="${pair#*:}"
    if [ "${!key:-}" != "$val" ]; then
      echo "ERROR: manifest $key='${!key:-}' != saved input '$val'." >&2
      exit 1
    fi
  done

  # 4. Account + region still match what was reviewed.
  local account region
  account="$(aws sts get-caller-identity --query Account --output text)"
  region="$(sed -n 's/.*aws_region *= *"\([^"]*\)".*/\1/p' versions.tf | head -1)"
  [ -n "$region" ] || { echo "ERROR: could not determine aws_region from versions.tf." >&2; exit 1; }
  if [ "$account" != "${AWS_ACCOUNT_ID:?}" ]; then
    echo "ERROR: AWS account changed (${AWS_ACCOUNT_ID} -> ${account})." >&2
    exit 1
  fi
  if [ "$region" != "${AWS_REGION:?}" ]; then
    echo "ERROR: AWS region changed (${AWS_REGION} -> ${region})." >&2
    exit 1
  fi

  # 5. Resolved AMI inside the plan still matches the reviewed one.
  local ami
  ami="$(plan_ami "$PLAN_FILE")"
  if [ -z "$ami" ] || [ "$ami" != "${RESOLVED_AMI:?}" ]; then
    echo "ERROR: plan AMI mismatch (manifest=${RESOLVED_AMI:-?} plan=${ami:-?})." >&2
    exit 1
  fi

  echo "Saved plan verified: sha256=${PLAN_SHA256:0:16}… account=${account} region=${region} ami=${ami} age=${age}s"
}

echo "== Disposable acceptance ${MODE} =="
echo "run_id=${RUN_ID} expires_at=${EXPIRES_AT} expires_hours=${EXPIRES_HOURS} mode=${MODE}"
echo "vars file: $VARS_FILE (original inputs preserved)"
case "$MODE" in
  plan)
    terraform plan "${VARS[@]}" -out="$PLAN_FILE"
    created_epoch="$(date -u +%s)"
    account="$(aws sts get-caller-identity --query Account --output text)"
    region="$(sed -n 's/.*aws_region *= *"\([^"]*\)".*/\1/p' versions.tf | head -1)"
    ami="$(plan_ami "$PLAN_FILE")"
    [ -n "$ami" ] || { echo "ERROR: could not resolve AMI from plan." >&2; exit 1; }
    write_manifest "$(sha256sum "$PLAN_FILE" | awk '{print $1}')" \
      "$created_epoch" "$account" "$region" "$ami"
    echo "Plan saved: $PLAN_FILE"
    echo "Manifest:   $PLAN_MANIFEST (sha256, account, region, AMI recorded)"
    echo "Review the plan above, then run: $0 apply"
    ;;
  show-plan)
    terraform show "$PLAN_FILE"
    ;;
  apply)
    verify_saved_plan
    terraform apply "$PLAN_FILE"
    ;;
  *) echo "usage: $0 [plan|apply|show-plan]" >&2; exit 2 ;;
esac
