#!/usr/bin/env bash
# Acceptance-readiness gate for a disposable host.
# Cloud-init / user-data COMPLETING is not sufficient — this script
# performs real verification. Run via SSM on each host; exit 0 only
# when every check passes. Output is evidence, not assumption.
#
# Usage (on host): bash acceptance-ready.sh <control|exec>
set -euo pipefail
ROLE="${1:?usage: acceptance-ready.sh <control|exec>}"
fails=0

ok()   { echo "PASS: $1"; }
bad()  { echo "FAIL: $1"; fails=$((fails+1)); }

check() { # check <desc> <command...>
  local desc="$1"; shift
  if "$@" >/dev/null 2>&1; then ok "$desc"; else bad "$desc"; fi
}

echo "=== acceptance-ready role=$ROLE host=$(hostname) $(date -u +%FT%TZ) ==="

check "docker daemon responsive" docker info
check "docker compose v2" docker compose version
check "aws cli" aws --version
check "IMDSv2 token endpoint" \
  curl -sf -X PUT "http://169.254.169.254/latest/api/token" \
    -H "X-aws-ec2-metadata-token-ttl-seconds: 60" -o /dev/null

if [ "$ROLE" = "exec" ]; then
  check "runsc installed" runsc --version
  # Real runtime check: run a container under gVisor.
  if docker run --rm --runtime=runsc hello-world >/dev/null 2>&1; then
    ok "runsc container execution"
  else
    bad "runsc container execution"
  fi
  check "runsc registered in docker" \
    docker info --format '{{json .Runtimes}}' | grep -q runsc
  check "iptables present" iptables --version
elif [ "$ROLE" = "control" ]; then
  check "postgresql client" psql --version
  check "redis tools" redis-cli --version
fi

echo "=== result: $([ $fails -eq 0 ] && echo READY || echo NOT-READY) failures=$fails ==="
[ "$fails" -eq 0 ]
