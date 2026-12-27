#!/usr/bin/env bash
# Negative + positive tests for verify-clean.sh using a stubbed
# AWS CLI. No real AWS calls are made.
set -euo pipefail
cd "$(dirname "$0")"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
PASS=0; FAIL=0

expect() { # expect <desc> <expected-exit> <actual-exit>
  if [ "$2" = "$3" ]; then PASS=$((PASS+1)); echo "ok: $1"
  else FAIL=$((FAIL+1)); echo "FAIL: $1 (expected $2 got $3)"; fi
}

# Stub aws: returns canned JSON per service; MODE env controls behavior.
cat > "$TMP/aws-stub" <<'STUB'
#!/usr/bin/env bash
mode="${STUB_MODE:-empty}"
svc="$1"; shift
case "$svc" in
  ec2|iam|lambda|events|cloudwatch|logs)
    case "$mode" in
      error)   echo "An error occurred (AuthFailure)" >&2; exit 255 ;;
      garbage) echo "not-json{{{" ; exit 0 ;;
      residue)
        case "$svc" in
          ec2) echo '{"Reservations":[{"Instances":[{"State":{"Name":"running"}}]}],"Volumes":[{"VolumeId":"vol-1"}],"Snapshots":[],"Addresses":[],"NetworkInterfaces":[],"Vpcs":[],"SecurityGroups":[],"InternetGateways":[],"RouteTables":[],"NatGateways":[],"NetworkAcls":[{"NetworkAclId":"acl-1"}]}' ;;
          iam) echo '{"InstanceProfiles":[{"InstanceProfileName":"cp-acceptance-x-control"}],"Roles":[]}' ;;
          *)    echo '{"Functions":[],"Rules":[],"MetricAlarms":[],"logGroups":[]}' ;;
        esac ;;
      *) # empty — valid zero-count responses per service
        case "$svc" in
          ec2) echo '{"Reservations":[],"Volumes":[],"Snapshots":[],"Addresses":[],"NetworkInterfaces":[],"Vpcs":[],"SecurityGroups":[],"InternetGateways":[],"RouteTables":[],"NatGateways":[],"NetworkAcls":[]}' ;;
          iam) echo '{"InstanceProfiles":[],"Roles":[]}' ;;
          lambda) echo '{"Functions":[]}' ;;
          events) echo '{"Rules":[]}' ;;
          cloudwatch) echo '{"MetricAlarms":[]}' ;;
          logs) echo '{"logGroups":[]}' ;;
        esac ;;
    esac ;;
  *) echo '{}' ;;
esac
STUB
chmod +x "$TMP/aws-stub"

run() { STUB_MODE="$1" AWS_CLI="$TMP/aws-stub" AWS_REGION=ap-southeast-2 \
        bash ./verify-clean.sh testrun >/dev/null 2>&1; echo $?; }

expect "clean environment exits 0"            0 "$(run empty)"
expect "aws api failure exits 1 (fail closed)" 1 "$(run error)"
expect "garbage response exits 1"             1 "$(run garbage)"
expect "residue exits 1"                      1 "$(run residue)"

echo "== verify-clean tests: $PASS passed, $FAIL failed =="
[ "$FAIL" -eq 0 ]
