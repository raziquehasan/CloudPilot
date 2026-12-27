#!/usr/bin/env bash
# Evidence collection for the disposable acceptance run.
# Run from an admin host with SSM access to both instances.
# Archives per-case evidence with SHA256SUMS.
#
# Usage: ./collect-evidence.sh <run_id> <out_dir>
set -euo pipefail

RUN_ID="${1:?usage: collect-evidence.sh <run_id> <out_dir>}"
OUT="${2:?usage: collect-evidence.sh <run_id> <out_dir>}"
mkdir -p "$OUT"

CONTROL_ID="$(aws ec2 describe-instances --region ap-southeast-2 \
  --filters "Name=tag:AcceptanceRun,Values=${RUN_ID}" \
            "Name=tag:Name,Values=cp-acceptance-${RUN_ID}-control" \
  --query 'Reservations[0].Instances[0].InstanceId' --output text)"
EXEC_ID="$(aws ec2 describe-instances --region ap-southeast-2 \
  --filters "Name=tag:AcceptanceRun,Values=${RUN_ID}" \
            "Name=tag:Name,Values=cp-acceptance-${RUN_ID}-exec" \
  --query 'Reservations[0].Instances[0].InstanceId' --output text)"

echo "control=$CONTROL_ID exec=$EXEC_ID"

ssm_run() { # ssm_run <instance-id> <label> <remote-command>
  local id="$1" label="$2" cmd="$3"
  aws ssm send-command --region ap-southeast-2 \
    --instance-ids "$id" --document-name "AWS-RunShellScript" \
    --parameters "commands=[\"$cmd\"]" \
    --query 'Command.CommandId' --output text \
    | xargs -I{} aws ssm get-command-invocation \
        --region ap-southeast-2 --command-id {} --instance-id "$id" \
        --query 'StandardOutputContent' --output text \
    > "$OUT/${label}.txt" || true
}

COLLECT='echo "=== date ==="; date -u +%FT%TZ
echo "=== docker ps -a ==="; docker ps -a --no-trunc
echo "=== docker info runtimes ==="; docker info --format "{{json .Runtimes}}"
echo "=== generation markers ==="; ls -la /var/lib/cloudpilot-isolated/ 2>/dev/null || true
echo "=== recorder ==="; cat /usr/local/bin/cloudpilot-docker-generation.py 2>/dev/null | sha256sum || true
echo "=== bootstrap log ==="; cat /var/log/acceptance-bootstrap.log 2>/dev/null || true'

ssm_run "$CONTROL_ID" "control-state" "$COLLECT"
ssm_run "$EXEC_ID" "exec-state" "$COLLECT"

aws ec2 describe-instance-status --region ap-southeast-2 \
  --instance-ids "$CONTROL_ID" "$EXEC_ID" --include-all-instances \
  --output json > "$OUT/ec2-status.json"
aws ec2 describe-instances --region ap-southeast-2 \
  --instance-ids "$CONTROL_ID" "$EXEC_ID" --output json \
  > "$OUT/ec2-instances.json"

( cd "$OUT" && sha256sum * > SHA256SUMS.txt )
echo "Evidence archived to $OUT"
