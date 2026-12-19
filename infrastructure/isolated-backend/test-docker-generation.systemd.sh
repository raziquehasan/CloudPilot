#!/bin/bash
# Actual Docker daemon restart on a GitHub-hosted disposable VM only.
set -euo pipefail
[[ ${1:-} == --disposable-github-runner && ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && $(id -u) == 0 ]]
HERE=$(cd "$(dirname "$0")" && pwd)
STATE=/var/lib/cloudpilot-isolated/state
HOOK=/etc/systemd/system/docker.service.d/20-cloudpilot-generation.conf
RECORDER=/usr/local/bin/cloudpilot-docker-generation.py
NAME=cloudpilot-boot-generation-fixture
DOCKER=(/usr/bin/docker --host unix:///var/run/docker.sock)
# Never stop Docker on a runner already hosting other workloads or overwrite an
# existing CloudPilot installation. The specified job has no service containers.
[[ ! -e $STATE && ! -e $HOOK && ! -e $RECORDER ]]
[[ -z $("${DOCKER[@]}" ps -q) ]]
[[ $("${DOCKER[@]}" info --format '{{.LiveRestoreEnabled}}') == false ]]
cleanup() {
    "${DOCKER[@]}" rm -f "$NAME" >/dev/null 2>&1 || true
    rm -f -- "$HOOK" "$RECORDER" "$STATE/infrastructure-generation.json"
    rmdir -- "$STATE" /var/lib/cloudpilot-isolated 2>/dev/null || true
    systemctl daemon-reload
}
trap cleanup EXIT
install -d -m 0755 "$STATE" "$(dirname "$HOOK")"
install -m 0755 "$HERE/bin/cloudpilot-docker-generation.py" "$RECORDER"
install -m 0644 "$HERE/systemd/docker.service.d/20-cloudpilot-generation.conf" "$HOOK"
systemctl daemon-reload
INVOCATION_ID=$(systemctl show docker.service -p InvocationID --value) "$RECORDER" start
old=$(python3 -c 'import json; print(json.load(open("/var/lib/cloudpilot-isolated/state/infrastructure-generation.json"))["generation"])')
# This is an isolated disposable container with no host mounts or restart policy.
container=$("${DOCKER[@]}" run -d --name "$NAME" --restart=no --label cloudpilot.managed=true node:22-alpine sleep 600)
source=$("${DOCKER[@]}" inspect -f '{{.State.StartedAt}}' "$container")
# Re-reading the same daemon invocation (e.g. a backend service process
# restart) must preserve the exact generation and shutdown evidence.
INVOCATION_ID=$(systemctl show docker.service -p InvocationID --value) "$RECORDER" start
[[ $(python3 -c 'import json; print(json.load(open("/var/lib/cloudpilot-isolated/state/infrastructure-generation.json"))["generation"])') == "$old" ]]
systemctl restart docker.service
systemctl is-active --quiet docker.service
[[ $("${DOCKER[@]}" inspect -f '{{.State.Running}}' "$container") == false ]]
[[ $("${DOCKER[@]}" inspect -f '{{.State.StartedAt}}' "$container") == "$source" ]]
finished=$("${DOCKER[@]}" inspect -f '{{.State.FinishedAt}}' "$container")
python3 - "$old" "$container" "$source" "$finished" <<'PYTHON'
import datetime
import json
from pathlib import Path
import sys
old, container, source, finished = sys.argv[1:]
marker = json.loads(Path('/var/lib/cloudpilot-isolated/state/infrastructure-generation.json').read_text())
assert not marker['stopping']
assert marker['generation'] != old
assert marker['generation'].split(':')[0] == old.split(':')[0]  # same Linux boot, new Docker invocation
stop = marker['previousStop']
assert stop['generation'] == old and stop['containers'][container] == source
parse = datetime.datetime.fromisoformat
assert parse(stop['at']) <= parse(finished) <= parse(marker['startedAt'])
assert (parse(finished) - parse(stop['at'])).total_seconds() <= 180
print('Actual Docker daemon restart preserved the exact shutdown cohort and changed only the daemon generation.')
PYTHON
# Verify the backend parser independently reads the root-owned current marker.
node --import tsx --input-type=module -e 'import { readInfrastructureGeneration } from "./apps/isolated-backend/src/infrastructure-generation.ts"; const marker = await readInfrastructureGeneration("/var/lib/cloudpilot-isolated/state"); if (!marker.previousStop) throw new Error("Missing verified shutdown cohort"); console.log("Authenticated backend marker parser accepted the new generation.")'
