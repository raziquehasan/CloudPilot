#!/usr/bin/env bash
# Evidence collection for the disposable acceptance run.
# Run from an admin host with SSM access to both instances.
# Archives per-case evidence with SHA256SUMS.
#
# SSM commands are dispatched then POLLED to a terminal state
# (Success/Failed/TimedOut/Cancelled) with a bounded timeout.
# A non-zero ResponseCode or missing output is a hard failure —
# evidence is never archived as successful when collection failed.
#
# Usage: ./collect-evidence.sh <run_id> <out_dir>
set -euo pipefail

RUN_ID="${1:?usage: collect-evidence.sh <run_id> <out_dir>}"
OUT="${2:?usage: collect-evidence.sh <run_id> <out_dir>}"
REGION="${AWS_REGION:-ap-southeast-2}"
POLL_SECONDS=5
POLL_MAX=24   # 120s ceiling per command
mkdir -p "$OUT"

CONTROL_ID="$(aws ec2 describe-instances --region "$REGION" \
  --filters "Name=tag:AcceptanceRun,Values=${RUN_ID}" \
            "Name=tag:Name,Values=cp-acceptance-${RUN_ID}-control" \
  --query 'Reservations[0].Instances[0].InstanceId' --output text)"
EXEC_ID="$(aws ec2 describe-instances --region "$REGION" \
  --filters "Name=tag:AcceptanceRun,Values=${RUN_ID}" \
            "Name=tag:Name,Values=cp-acceptance-${RUN_ID}-exec" \
  --query 'Reservations[0].Instances[0].InstanceId' --output text)"
[ "$CONTROL_ID" != "None" ] && [ -n "$CONTROL_ID" ] || { echo "control instance not found"; exit 1; }
[ "$EXEC_ID" != "None" ] && [ -n "$EXEC_ID" ] || { echo "exec instance not found"; exit 1; }

echo "control=$CONTROL_ID exec=$EXEC_ID"

# ssm_run <instance-id> <label> <remote-command>
# Dispatches, polls to terminal state, verifies exit code, writes
# stdout+stderr to <out>/<label>.txt. Returns nonzero on any
# collection failure so the caller can abort before archiving.
# The remote command is base64-encoded before being embedded in
# the SSM parameters JSON — embedded quotes/newlines in the
# script cannot corrupt parameter serialization.
ssm_run() {
  local id="$1" label="$2" cmd="$3"
  local cmd_id status elapsed=0 rc stdout stderr b64
  b64="$(printf '%s' "$cmd" | base64 | tr -d '\n')"
  cmd_id="$(aws ssm send-command --region "$REGION" \
    --instance-ids "$id" --document-name "AWS-RunShellScript" \
    --parameters "commands=[\"echo ${b64} | base64 -d | bash\"]" \
    --query 'Command.CommandId' --output text)"
  [ -n "$cmd_id" ] && [ "$cmd_id" != "None" ] || {
    echo "FAIL: send-command returned no id for $label"; return 1; }

  while :; do
    status="$(aws ssm list-command-invocations --region "$REGION" \
      --command-id "$cmd_id" --details \
      --query 'CommandInvocations[0].Status' --output text)"
    case "$status" in
      Success|Failed|TimedOut|Cancelled|Undeliverable|Terminated) break ;;
      *) sleep "$POLL_SECONDS"; elapsed=$((elapsed+POLL_SECONDS))
         [ "$elapsed" -ge $((POLL_SECONDS*POLL_MAX)) ] && {
           echo "FAIL: $label timed out after ${elapsed}s (last=$status)"; return 1; } ;;
    esac
  done

  rc="$(aws ssm list-command-invocations --region "$REGION" \
    --command-id "$cmd_id" --details \
    --query 'CommandInvocations[0].ResponseCode' --output text)"
  stdout="$(aws ssm get-command-invocation --region "$REGION" \
    --command-id "$cmd_id" --instance-id "$id" \
    --query 'StandardOutputContent' --output text)"
  stderr="$(aws ssm get-command-invocation --region "$REGION" \
    --command-id "$cmd_id" --instance-id "$id" \
    --query 'StandardErrorContent' --output text)"

  {
    echo "=== label=$label instance=$id command=$cmd_id ==="
    echo "=== status=$status response_code=$rc collected=$(date -u +%FT%TZ) ==="
    echo "--- stdout ---"; echo "$stdout"
    echo "--- stderr ---"; echo "$stderr"
  } > "$OUT/${label}.txt"

  if [ "$status" != "Success" ] || [ "$rc" != "0" ]; then
    echo "FAIL: $label status=$status rc=$rc (evidence in $OUT/${label}.txt)"
    return 1
  fi
  echo "ok: $label"
}

COLLECT='echo "=== date ==="; date -u +%FT%TZ
echo "=== docker ps -a ==="; docker ps -a --no-trunc
echo "=== docker info runtimes ==="; docker info --format "{{json .Runtimes}}"
echo "=== docker version ==="; docker --version
echo "=== generation markers ==="; ls -la /var/lib/cloudpilot-isolated/ 2>/dev/null || true
echo "=== recorder sha ==="; sha256sum /usr/local/bin/cloudpilot-docker-generation.py 2>/dev/null || true
echo "=== bootstrap log ==="; cat /var/log/acceptance-bootstrap.log 2>/dev/null || true'

ssm_run "$CONTROL_ID" "control-state" "$COLLECT"
ssm_run "$EXEC_ID"   "exec-state"   "$COLLECT"

aws ec2 describe-instance-status --region "$REGION" \
  --instance-ids "$CONTROL_ID" "$EXEC_ID" --include-all-instances \
  --output json > "$OUT/ec2-status.json"
aws ec2 describe-instances --region "$REGION" \
  --instance-ids "$CONTROL_ID" "$EXEC_ID" --output json \
  > "$OUT/ec2-instances.json"

( cd "$OUT" && sha256sum * > SHA256SUMS.txt )
echo "Evidence archived to $OUT"
