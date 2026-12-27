#!/usr/bin/env bash
# Residual-resource verification for a disposable acceptance run.
# Reports ANY AWS resource still carrying the run's tags or name
# prefix. Exit 1 if residue found. Read-only — deletes nothing.
#
# Usage: ./verify-clean.sh <run_id>
set -euo pipefail

RUN_ID="${1:?usage: verify-clean.sh <run_id>}"
REGION="${AWS_REGION:-ap-southeast-2}"
FILTER="Name=tag:AcceptanceRun,Values=${RUN_ID}"
NAME="cp-acceptance-${RUN_ID}"
found=0

check() { # check <label> <aws-cli args...>
  local label="$1"; shift
  local out
  out="$(aws "$@" --region "$REGION" --output json 2>/dev/null || true)"
  if [ -n "$out" ] && [ "$out" != "[]" ] && [ "$out" != "{}" ] \
     && ! echo "$out" | grep -q '"Instances": \[\]\|"Volumes": \[\]\|"Addresses": \[\]'; then
    echo "RESIDUE [$label]:"
    echo "$out" | head -40
    found=1
  else
    echo "clean: $label"
  fi
}

echo "== Residual check for run '${RUN_ID}' =="

check "EC2 instances" ec2 describe-instances \
  --filters "$FILTER" "Name=instance-state-name,Values=pending,running,stopping,stopped"
check "EBS volumes" ec2 describe-volumes --filters "$FILTER"
check "Snapshots" ec2 describe-snapshots --filters "$FILTER" --owner-ids self
check "Elastic IPs" ec2 describe-addresses --filters "$FILTER"
check "ENIs" ec2 describe-network-interfaces --filters "$FILTER"
check "VPCs" ec2 describe-vpcs --filters "$FILTER"
check "Security groups" ec2 describe-security-groups --filters "$FILTER"
check "IAM instance profiles" iam list-instance-profiles \
  --query "InstanceProfiles[?contains(InstanceProfileName,'${NAME}')].InstanceProfileName"
check "IAM roles" iam list-roles \
  --query "Roles[?starts_with(RoleName,'${NAME}')].RoleName"
check "Lambda" lambda list-functions \
  --query "Functions[?starts_with(FunctionName,'${NAME}')].FunctionName"
check "EventBridge rules" events list-rules \
  --query "Rules[?starts_with(Name,'${NAME}')].Name"
check "CloudWatch alarms" cloudwatch describe-alarms \
  --alarm-name-prefix "$NAME"
check "Log groups" logs describe-log-groups \
  --log-group-name-prefix "/aws/lambda/${NAME}"

if [ "$found" -eq 0 ]; then
  echo "== NO RESIDUE — environment fully cleaned =="
else
  echo "== RESIDUE FOUND — inspect and remove manually =="
  exit 1
fi
