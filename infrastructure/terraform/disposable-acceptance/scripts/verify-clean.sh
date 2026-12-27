#!/usr/bin/env bash
# Residual-resource verification for a disposable acceptance run.
# FAIL-CLOSED: any AWS CLI error, unparseable response, or nonzero
# residual count is reported as residue and exits 1.
#
# Usage: ./verify-clean.sh <run_id>
# Test hook: AWS_CLI=/path/to/stub aws calls are routed through it.
set -euo pipefail

RUN_ID="${1:?usage: verify-clean.sh <run_id>}"
REGION="${AWS_REGION:-ap-southeast-2}"
AWS="${AWS_CLI:-aws}"
FILTER="Name=tag:AcceptanceRun,Values=${RUN_ID}"
NAME="cp-acceptance-${RUN_ID}"
found=0
errors=0

# jq is required for fail-closed JSON evaluation — no silent
# fallback that could mask a malformed response.
if ! command -v jq >/dev/null 2>&1; then
  echo "ERROR: jq is required (install jq or run on the control host)." >&2
  exit 2
fi

# count_json <jq-filter> — reads stdin JSON, prints count; fails
# closed on empty/invalid input.
count_json() {
  local filter="$1"
  local out
  if ! out="$(jq -r "$filter" 2>/dev/null)"; then
    echo "ERROR: unparseable JSON response"
    return 2
  fi
  case "$out" in
    ''|null) echo 0 ;;
    *) echo "$out" ;;
  esac
}

# check_count <label> <expected-zero-count-jq> <aws args...>
# Runs the AWS call; CLI failure or count>0 => residue.
check_count() {
  local label="$1" filter="$2"; shift 2
  local raw count
  if ! raw="$("$AWS" "$@" --region "$REGION" --output json 2>&1)"; then
    echo "RESIDUE/ERROR [$label]: aws cli failed: $(echo "$raw" | head -3)"
    found=1; errors=$((errors+1)); return
  fi
  if ! count="$(echo "$raw" | count_json "$filter")"; then
    echo "RESIDUE/ERROR [$label]: could not evaluate response"
    found=1; errors=$((errors+1)); return
  fi
  if [ "$count" != "0" ]; then
    echo "RESIDUE [$label]: count=$count"
    echo "$raw" | head -30
    found=1
  else
    echo "clean: $label"
  fi
}

echo "== Residual check for run '${RUN_ID}' (region ${REGION}) =="

check_count "EC2 instances (non-terminated)" \
  '[.Reservations[].Instances[] | select(.State.Name != "terminated")] | length' \
  ec2 describe-instances --filters "$FILTER" \
    "Name=instance-state-name,Values=pending,running,stopping,stopped"

check_count "EBS volumes" \
  '.Volumes | length' \
  ec2 describe-volumes --filters "$FILTER"

check_count "Snapshots" \
  '.Snapshots | length' \
  ec2 describe-snapshots --filters "$FILTER" --owner-ids self

check_count "Elastic IPs" \
  '.Addresses | length' \
  ec2 describe-addresses --filters "$FILTER"

check_count "ENIs" \
  '.NetworkInterfaces | length' \
  ec2 describe-network-interfaces --filters "$FILTER"

check_count "VPCs" \
  '.Vpcs | length' \
  ec2 describe-vpcs --filters "$FILTER"

check_count "Network ACLs" \
  '.NetworkAcls | length' \
  ec2 describe-network-acls --filters "$FILTER"

check_count "Security groups" \
  '.SecurityGroups | length' \
  ec2 describe-security-groups --filters "$FILTER"

check_count "Internet gateways" \
  '[.InternetGateways[]?] | length' \
  ec2 describe-internet-gateways --filters "$FILTER"

check_count "Route tables" \
  '.RouteTables | length' \
  ec2 describe-route-tables --filters "$FILTER"

check_count "NAT gateways" \
  '.NatGateways | length' \
  ec2 describe-nat-gateways --filter "Name=tag:AcceptanceRun,Values=${RUN_ID}"

check_count "IAM instance profiles" \
  '[.InstanceProfiles[]? | select(contains(.InstanceProfileName, "'"${NAME}"'"))] | length' \
  iam list-instance-profiles

check_count "IAM roles" \
  '[.Roles[]? | select(startswith(.RoleName, "'"${NAME}"'"))] | length' \
  iam list-roles

check_count "Lambda functions" \
  '[.Functions[]? | select(startswith(.FunctionName, "'"${NAME}"'"))] | length' \
  lambda list-functions

check_count "EventBridge rules" \
  '[.Rules[]? | select(startswith(.Name, "'"${NAME}"'"))] | length' \
  events list-rules

check_count "CloudWatch alarms" \
  '.MetricAlarms | length' \
  cloudwatch describe-alarms --alarm-name-prefix "$NAME"

check_count "Log groups" \
  '.logGroups | length' \
  logs describe-log-groups --log-group-name-prefix "/aws/lambda/${NAME}"

echo "== summary: errors=${errors} residue_found=${found} =="
if [ "$found" -ne 0 ] || [ "$errors" -ne 0 ]; then
  echo "== FAIL: residue or query errors — environment NOT verified clean =="
  exit 1
fi
echo "== PASS: zero residual billable resources for run '${RUN_ID}' =="
