#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
unset CDPATH

old=/home/ubuntu/CloudPilot
new=/home/ubuntu/cloudpilot-releases/0a4afa1
old_sha=b41e226c7605e6431f2116c01ad250b690537789
new_sha=0a4afa180bb5a4481548b619606fac031800b4b0
state=/var/lib/cloudpilot-release-0a4afa1
inputs=/etc/cloudpilot/release-0a4afa1
ops_manifest=/etc/cloudpilot/operational-overlays
release_tag=0a4afa1
console=no
phase6=no
old_api_port=8000
old_web_port=3000
toolkit=$(dirname -- "$(realpath -- "${BASH_SOURCE[0]}")")
units=(cloudpilot-api.service cloudpilot-web.service cloudpilot-worker.service)
stop_order=(cloudpilot-web.service cloudpilot-api.service cloudpilot-worker.service)
start_order=(cloudpilot-api.service cloudpilot-web.service cloudpilot-worker.service)
step=initialization
transaction=no
previous_worker_stopped=no
approved_recovery_scope=
release_trust=
rotation_digest=
rotated_toolkit_digest=

fail() {
  printf 'NO-GO [%s%s]\n' "${mode:+$mode/}" "$step"  >&3
  if [[ $transaction == yes ]]; then
    if [[ $phase6 == yes && $mode == deploy && -f $state/prepared &&
          ! -e $state/interruption-started && ! -L $state/interruption-started ]]; then
      printf 'Keep submissions blocked. The prepared transaction can be checked by rerunning deploy with fresh approval.\n' >&3
    else
      printf 'Keep submissions blocked. Verify systemd jobs have settled and follow the rollback runbook.\n' >&3
    fi
    if [[ -e $state/migration-started && ! -e $state/migration-verified ]]; then
      printf 'Migration outcome is uncertain. Keep application units stopped and reconcile schema and ledger.\n' >&3
    fi
  fi
  exit 1
}
exec 3>&2 2>/dev/null
trap fail ERR
trap fail INT TERM HUP

# Keep command output private even when an underlying tool fails.
bounded() { timeout --kill-after=3s "$@" 2>/dev/null; }
ctl() { bounded 8s systemctl --no-pager "$@"; }
property() { ctl show --value -p "$2" "$1"; }

report_duration() {
  if [[ $phase6 == yes ]]; then printf '%s took %ss\n' "$1" "$((SECONDS - $2))" >&3; fi
}

timed() {
  local label=$1 started=$SECONDS
  shift
  "$@"
  report_duration "$label" "$started"
}

override() {
  local name=99-cloudpilot-release.conf
  if [[ $phase6 == yes ]]; then name=zz-cloudpilot-phase6.conf; fi
  printf '/etc/systemd/system/%s.d/%s' "$1" "$name"
}

evidence_directory() {
  local directory=/var/lib/cloudpilot-release-evidence-0a4afa1 run_id marker boot_id
  if [[ $console == yes ]]; then directory=/var/lib/cloudpilot-release-evidence-7403edc; fi
  if [[ $phase6 == yes ]]; then directory="/var/lib/cloudpilot-release-evidence-$release_tag"; fi
  if [[ -n ${RUNNER_ENVIRONMENT:-}${GITHUB_ACTIONS:-}${GITHUB_RUN_ID:-} ]]; then
    run_id=${GITHUB_RUN_ID:-}
    [[ ${RUNNER_ENVIRONMENT:-} == github-hosted && ${GITHUB_ACTIONS:-} == true &&
       $run_id =~ ^[0-9]+$ ]] || return 1
    marker="/run/cloudpilot-release-rehearsal-$run_id"
    boot_id=$(cat /proc/sys/kernel/random/boot_id) || return 1
    [[ -f $marker && ! -L $marker && $(stat -c '%u:%a:%h' "$marker") == 0:600:1 &&
       $(cat "$marker") == "$run_id $boot_id" ]] || return 1
    directory="/var/lib/cloudpilot-release-rehearsal-evidence-$run_id"
  fi
  printf '%s\n' "$directory"
}

safe_override_dir() {
  local dir=$1 metadata owner mode device
  [[ -d $dir && ! -L $dir ]] || return 1
  metadata=$(stat -c '%u:%a:%d' -- "$dir") || return 1
  IFS=: read -r owner mode device <<<"$metadata"
  [[ $owner == 0 && $mode =~ ^[0-7]{3,4}$ && $device == "$(stat -c '%d' /var/lib)" ]] || return 1
  (( (8#$mode & 0022) == 0 ))
}

ask() {
  local entered started=$SECONDS
  printf '%s\nType %s within 300 seconds: ' "$2" "$1"  >&3
  IFS= read -r -t 300 entered </dev/tty || fail
  [[ $entered == "$1" ]] || fail
  report_duration "$step approval" "$started"
}

check_evidence() {
  local phase=$1 scope_check=${2:-live} directory gate max_age reference='' binding='' scope
  local started=$SECONDS
  local -a gates
  step='evidence-directory'
  directory=$(evidence_directory) || fail
  case $phase in
    release)
      gates=(release-provenance effective-flags identity-permissions dependency-health metadata-firewall)
      max_age=900
      ;;
    drain)
      if [[ $scope_check == live ]]; then check_submission_barrier; fi
      gates=(submission-barrier queue-drain database-outbox-drain recovery-drain)
      max_age=120
      ;;
    *) fail ;;
  esac
  step="evidence-$phase-directory"
  [[ -d $directory && ! -L $directory && $(stat -c "%u:%a" "$directory") == 0:700 ]] || fail
  if [[ $phase6 == yes ]]; then
    step='evidence-recovery-scope'
    if [[ $scope_check == live ]]; then
      local scope_started=$SECONDS
      scope=$(bounded 45s python3 -I "$toolkit/cloudpilot-release-evidence.py" --phase6 "$new_sha" "$mode" recovery-scope) ||
        evidence_refused "$scope"
      report_duration 'Observer scope and dependency binding' "$scope_started"
    else
      scope=$approved_recovery_scope
    fi
    [[ $scope =~ ^([A-Za-z0-9][A-Za-z0-9._-]{0,127})\ ([a-f0-9]{64})$ ]] || fail
    reference=${BASH_REMATCH[1]} binding=${BASH_REMATCH[2]}
    if [[ -n $approved_recovery_scope && $scope != "$approved_recovery_scope" ]]; then
      printf 'Evidence rejected: approved observer reference or dependency binding changed.\n' >&3
      fail
    fi
    approved_recovery_scope=$scope
  fi
  for gate in "${gates[@]}"; do
    step="evidence-$gate"
    python3 -I -c '
import json
import os
import re
import stat
import sys
import time

path, gate, old_sha, new_sha, mode, max_age, docker_id, firewall_id, approved_reference, binding = sys.argv[1:]
def reject(reason):
    print(f"Evidence {gate} rejected: {reason}", file=sys.stderr)
    sys.exit(1)

def unique_dict(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        reject("duplicate JSON key")
    return result

try:
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1:
            reject("expected a root-owned mode-0600 regular file with one link")
        raw = file.read(4097)
        if len(raw) > 4096:
            reject("record exceeds 4096 bytes")
        record = json.loads(raw, object_pairs_hook=unique_dict)
except OSError:
    reject("record missing, unreadable or unsafe to open")
except (ValueError, RecursionError):
    reject("malformed JSON")
try:
    with open("/proc/sys/kernel/random/boot_id", encoding="ascii") as boot:
        boot_id = boot.read().strip()
except OSError:
    reject("local boot identity unavailable")
expected = dict(gate=gate, old_sha=old_sha, new_sha=new_sha, mode=mode,
                boot_id=boot_id, docker_invocation=docker_id, firewall_invocation=firewall_id,
                verdict="pass")
if approved_reference:
    expected.update(reference=approved_reference, dependency_binding=binding)
if not isinstance(record, dict) or set(record) != set(expected) | {"source", "observed_at", "reference"}:
    reject("unexpected record fields")
for key, value in expected.items():
    if record[key] != value:
        reject(f"{key} mismatch")
source = record.get("source")
operator_gates = {"submission-barrier", "release-provenance", "identity-permissions"}
if source != "observer" and (source != "operator-attestation" or gate not in operator_gates):
    reject("invalid evidence source")
timestamp = record.get("observed_at")
reference = record.get("reference")
if not isinstance(reference, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", reference):
    reject("invalid observer reference")
if type(timestamp) is not int or not 0 <= timestamp <= 2**63 - 1:
    reject("observed_at must be a valid Unix timestamp")
age = time.time() - timestamp
if not 0 <= age <= int(max_age):
    reject(f"observed_at outside freshness window (age={age:.3f}s maximum={max_age}s)")
' "$directory/$gate.json" "$gate" "$old_sha" "$new_sha" "$mode" "$max_age" \
      "$docker_invocation" "$firewall_invocation" "$reference" "$binding" 2>&3 || fail
  done
  report_duration "$phase evidence validation" "$started"
}

evidence_refused() {
  local response=$1 reason
  if reason=$(python3 -I -c '
import json
import re
import sys
reason = json.load(sys.stdin)["reason"]
if not re.fullmatch(r"[a-z0-9 .:=_-]{1,180}", reason):
    sys.exit(1)
print(reason)
' <<<"$response"); then
    printf 'Evidence observer refused: %s\n' "$reason" >&3
  else
    printf 'Evidence observer timed out or returned no usable diagnostic.\n' >&3
  fi
  fail
}

check_submission_barrier() {
  if [[ $phase6 == yes ]]; then
    local result started=$SECONDS
    step='live-submission-barrier'
    result=$(bounded 55s python3 -I "$toolkit/cloudpilot-release-evidence.py" \
      --phase6 "$new_sha" "$mode" check-submission-barrier) || evidence_refused "$result"
    report_duration 'Live submission barrier' "$started"
  fi
}

refresh_cutover_drain() {
  local result reference binding started=$SECONDS
  step=evidence-refresh
  read -r reference binding <<<"$approved_recovery_scope"
  printf 'Final containment and drain evidence will be collected after fresh submission-barrier approval.\n' >&3
  result=$(timeout --foreground --kill-after=3s 480s python3 -I "$toolkit/cloudpilot-release-evidence.py" \
    --phase6 "$new_sha" "$mode" refresh-cutover-drain --cutover-scope \
    "$reference" "$binding" "$docker_invocation" "$firewall_invocation" </dev/tty 2>&3) || evidence_refused "$result"
  report_duration 'Cutover evidence approval and observation' "$started"
}

check_stopped_previous_worker() {
  step='stopped-previous-worker'
  bounded 55s python3 -I "$toolkit/cloudpilot-release-evidence.py" \
    --phase6 "$new_sha" "$mode" check-stopped-previous-worker >/dev/null || fail
}

verify_previous_unit() {
  if [[ $1 == cloudpilot-worker.service && ${previous_worker_stopped:-no} == yes ]]; then
    check_stopped_previous_worker
  else
    live_unit "$1" "$old" || fail
  fi
}

check_candidate_worker_maintenance() {
  if [[ ${previous_worker_stopped:-no} == yes ]]; then
    step='candidate-worker-maintenance'
    local attempt
    for ((attempt=1; attempt<=8; attempt++)); do
      if bounded 10s python3 -I "$toolkit/cloudpilot-release-evidence.py" --phase6 "$new_sha" \
        "$mode" check-candidate-worker-maintenance >/dev/null; then return 0; fi
      if (( attempt < 8 )); then sleep 2; fi
    done
    fail
  fi
}

no_jobs() {
  local jobs
  jobs=$(ctl list-jobs --no-legend --plain) || return 1
  [[ -z $jobs || $jobs == "No jobs running." ]]
}

wait_for_idle_systemd() {
  local attempt
  for ((attempt=1; attempt<=15; attempt++)); do
    no_jobs && return 0
    if (( attempt < 15 )); then sleep 1; fi
  done
  return 1
}

unit_property_dump() {
  local unit=$1 service=org.freedesktop.systemd1 object interface
  object="/org/freedesktop/systemd1/unit/${unit//-/_2d}"
  object="${object//./_2e}"
  for interface in Unit Service; do
    bounded 8s busctl --system --json=short call "$service" "$object" \
      org.freedesktop.DBus.Properties GetAll s "$service.$interface" || return 1
  done
}

unit_env_files() {
  unit_property_dump "$1" | python3 -I -c '
import json
import sys

properties = {}
for line in sys.stdin:
    reply = json.loads(line)
    if reply["type"] != "a{sv}" or len(reply["data"]) != 1:
        raise ValueError("unexpected properties signature")
    properties.update(reply["data"][0])
entries = properties["EnvironmentFiles"]
if entries["type"] != "a(sb)":
    raise ValueError("unexpected environment file signature")
for path, _optional in entries["data"]:
    print(path)
'
}

# Keep the allowlist explicit. WorkingDirectory is checked separately.
settings_fingerprints() {
  local unit=$1 verify_flags=${2:-no} transition=${3:-legacy}
  local -a properties=(
    FragmentPath User Group SupplementaryGroups DynamicUser Type
    Environment EnvironmentFiles PassEnvironment UnsetEnvironment ExecSearchPath
    Requires Wants After Before BindsTo PartOf Requisite Conflicts Upholds
    RequiresMountsFor OnFailure OnSuccess PropagatesReloadTo PropagatesStopTo
    NoNewPrivileges StateDirectory StateDirectoryMode UMask
    ProtectSystem ProtectHome PrivateTmp PrivateDevices PrivateNetwork
    CapabilityBoundingSet AmbientCapabilities RestrictAddressFamilies
    SystemCallFilter ReadWritePaths ReadOnlyPaths InaccessiblePaths
    Restart RestartUSec KillMode KillSignal TimeoutStartUSec TimeoutStopUSec
  )
  local -a commands=(ExecConditionEx ExecStartPreEx ExecStartEx ExecStartPostEx
    ExecReloadEx ExecStopEx ExecStopPostEx)
  local previous_overlay=
  if [[ $transition == baseline ]]; then
    previous_overlay=$(approved_previous_overlay "$unit") || return 1
  fi
  unit_property_dump "$unit" | python3 -I -c '
import hashlib
import hmac
import json
import os
import re
import runpy
import sys

with open(sys.argv[1], encoding="ascii") as key_file:
    key = bytes.fromhex(key_file.read().strip())
if len(key) != 32:
    raise ValueError("invalid fingerprint key")
override = sys.argv[2]
release_roots = set(sys.argv[3:5])
unit, verify_flags, transition, inputs, phase6, previous_overlay = sys.argv[5:11]
ops_manifest, ops_policy_path, release_commit, previous_commit = sys.argv[11:15]
expected = set(sys.argv[15:])
ops_policy = runpy.run_path(ops_policy_path)
role = unit.removeprefix("cloudpilot-").removesuffix(".service")
try:
    approved_ops = frozenset(ops_policy["approved_unit_overlays"](role, phase6 == "yes", ops_manifest))
except (OSError, ValueError) as error:
    raise ValueError("unapproved operational overlay") from error
dependencies = set("Requires Wants After Before BindsTo PartOf Requisite Conflicts Upholds RequiresMountsFor OnFailure OnSuccess PropagatesReloadTo PropagatesStopTo".split())
properties = {}
for line in sys.stdin:
    reply = json.loads(line)
    if reply["type"] != "a{sv}" or len(reply["data"]) != 1:
        raise ValueError("unexpected properties signature")
    properties.update(reply["data"][0])
settings = {}
for name in expected:
    entry = properties[name]
    value = entry["data"]
    if name.endswith("Ex"):
        if entry["type"] != "a(sasasttttuii)" or not isinstance(value, list):
            raise ValueError("unexpected command signature")
        commands = []
        for command in value:
            if len(command) != 10:
                raise ValueError("unexpected command record")
            # The tail holds four timestamps, PID, exit code and exit status.
            path, argv, flags = command[:3]
            commands.append([path, argv, sorted(flags)])
        value = commands
    elif name in dependencies:
        if entry["type"] != "as":
            raise ValueError("unexpected dependency signature")
        value = set(value)
        if name == "RequiresMountsFor":
            # systemd adds WorkingDirectory itself as a mount path requirement.
            # Source hashes still protect explicit directives and Requires/After
            # must retain the resolved mount-unit edges.
            value -= release_roots
        value = sorted(value)
    settings[name] = value

overlay_roles = {"api", "web", "worker"} if phase6 == "yes" else {"api", "web"}
console_file = f"{inputs}/{role}.env" if transition != "legacy" and role in overlay_roles else None
if console_file and role == "web":
    if transition == "target":
        argv = ["/usr/bin/node", "node_modules/next/dist/bin/next", "start", "apps/web", "--hostname", "127.0.0.1", "--port", "3101"]
        if settings["ExecStartEx"] != [[argv[0], argv, []]]:
            raise ValueError("unapproved console web command")
    settings["ExecStartEx"] = "reviewed console web transition"

# Cover directives outside the effective-property allowlist and keep drop-in
# precedence. Only the already ownership-checked transaction override is ignored.
sources = [settings["FragmentPath"], *properties["DropInPaths"]["data"]]
settings["UnitSources"] = []
for path in sources:
    if path != override:
        with open(path, "rb") as source:
            settings["UnitSources"].append([path, hashlib.file_digest(source, "sha256").hexdigest()])
settings["EnvironmentFileContents"] = []
environment_files = properties["EnvironmentFiles"]
if environment_files["type"] != "a(sb)":
    raise ValueError("unexpected environment file signature")
if approved_ops:
    ops_policy["unit_overlay_assignments"](
        [path for path, _optional in environment_files["data"] if path in approved_ops],
        role, phase6 == "yes", ops_manifest)
if console_file:
    entries = environment_files["data"]
    anchor = console_file if transition == "target" else previous_overlay
    if anchor:
        positions = [index for index, entry in enumerate(entries) if entry[0] == anchor]
        if len(positions) != 1 or entries[positions[0]][1] is not False:
            raise ValueError("unapproved console environment order")
        anchor_index = positions[0]
        # Operational overlays keep top precedence: they may only follow the
        # release overlay, and only when explicitly approved by the manifest.
        for index, (path, _optional) in enumerate(entries):
            if path in approved_ops and index < anchor_index:
                raise ValueError("unapproved operational overlay precedence")
        for path, _optional in entries[anchor_index + 1:]:
            if path not in approved_ops:
                raise ValueError("unapproved console environment order")
        settings["EnvironmentFiles"] = entries[:anchor_index] + entries[anchor_index + 1:]
        if transition != "target" and any(path == console_file for path, _ in entries):
            raise ValueError("console environment present at baseline")
    elif any(path == console_file for path, _ in entries):
        raise ValueError("console environment present at baseline")
disabled = {
    "cloudpilot-api.service": {"AWS_INVENTORY_ENABLED", "AUTO_RECOVERY_ENABLED", "MANUAL_RECOVERY_ENABLED"},
    "cloudpilot-web.service": {"PERSONA_ASSISTANT_READ_ONLY"},
    "cloudpilot-worker.service": {"AUTO_RECOVERY_ENABLED", "MANUAL_RECOVERY_ENABLED", "HEALTH_MONITORING_ENABLED", "INFRASTRUCTURE_BOOT_RECOVERY_ENABLED"},
}.get(unit, set()) if verify_flags == "yes" else set()
effective = {}
if disabled:
    if properties["Environment"]["type"] != "as" or properties["UnsetEnvironment"]["type"] != "as":
        raise ValueError("unexpected environment signature")
    for entry in properties["Environment"]["data"]:
        name, _, value = entry.partition("=")
        if name in disabled:
            effective[name] = value
for path, optional in environment_files["data"]:
    if not os.path.isabs(path):
        raise ValueError("unexpected environment file path")
    try:
        with open(path, "rb") as environment:
            digest = hashlib.file_digest(environment, "sha256").hexdigest()
            if disabled:
                environment.seek(0)
                # Refuse syntax that could change the meaning of later lines.
                raw = environment.read(1024 * 1024 + 1)
                if len(raw) > 1024 * 1024:
                    raise ValueError("oversized environment file")
                for line in raw.decode("utf-8").splitlines():
                    if not line or line.startswith("#"):
                        continue
                    entry = re.fullmatch(r"([A-Za-z_][A-Za-z_0-9]*)=([A-Za-z0-9_.,:/@%+?&=~-]*)", line)
                    if not entry:
                        raise ValueError("unsupported environment file syntax")
                    name, value = entry.groups()
                    if name in disabled:
                        effective[name] = value
    except FileNotFoundError:
        if not optional:
            raise
        digest = None
    if not ((console_file and transition == "target" and path == console_file) or
            (previous_overlay and transition == "baseline" and path == previous_overlay)):
        settings["EnvironmentFileContents"].append([path, digest])
if disabled:
    unset = {entry.partition("=")[0] for entry in properties["UnsetEnvironment"]["data"]}
    try:
        features = runpy.run_path(os.path.join(os.path.dirname(ops_policy_path),
                                               "cloudpilot-release-features.py"))
        policy_inputs, policy_commit = inputs, release_commit
        if phase6 == "yes" and transition != "target":
            if transition not in ("baseline", "legacy"):
                raise ValueError("invalid feature policy transition")
            if not re.fullmatch(r"[a-f0-9]{40}", previous_commit):
                raise ValueError("invalid previous feature policy commit")
            policy_inputs = os.path.join(os.path.dirname(inputs),
                                         "release-phase6-" + previous_commit)
            policy_commit = previous_commit
        policy_reader = (
            features["previous_activations"]
            if phase6 == "yes" and transition != "target"
            else features["activations"]
        )
        approved = policy_reader(policy_inputs, policy_commit).get(
            unit.removeprefix("cloudpilot-").removesuffix(".service"), {})
    except (OSError, ValueError, KeyError) as error:
        raise ValueError("unapproved feature activation policy") from error
    for name in disabled:
        if effective.get(name, "false" if name == "INFRASTRUCTURE_BOOT_RECOVERY_ENABLED" else None) != approved.get(name, "false") or name in unset:
            raise ValueError("unsafe effective feature flags")
for name, value in sorted(settings.items()):
    payload = json.dumps([name, value], ensure_ascii=True, separators=(",", ":"))
    print(name, hmac.new(key, payload.encode(), hashlib.sha256).hexdigest())
' "$state/fingerprint-key" "$(override "$unit")" "$old" "$new" "$unit" "$verify_flags" "$transition" "$inputs" "$phase6" "$previous_overlay" "$ops_manifest" "$toolkit/cloudpilot-release-console-config.py" "$new_sha" "$old_sha" "${properties[@]}" "${commands[@]}"
}

# Verify the candidate feature policy covers the effective gated flags before
# any interruption. The post-switch overlay is substituted for the previous
# one so the check sees the configuration the units will run with.
check_feature_policy() {
  step='feature-policy-preflight'
  local unit role old_overlay dump_dir
  dump_dir=$(mktemp -d /run/cloudpilot-feature-policy.XXXXXX) || return 1
  chmod 700 "$dump_dir"
  for unit in "${units[@]}"; do
    role=${unit#cloudpilot-}
    role=${role%.service}
    old_overlay=$(approved_previous_overlay "$unit") || { rm -rf -- "$dump_dir"; return 1; }
    unit_property_dump "$unit" >"$dump_dir/$role.dump" || { rm -rf -- "$dump_dir"; return 1; }
    printf '%s\n%s\n' "$old_overlay" "$inputs/$role.env" >"$dump_dir/$role.overlays" ||
      { rm -rf -- "$dump_dir"; return 1; }
  done
  python3 -I "$toolkit/cloudpilot-release-features.py" check-effective \
    "$inputs" "$new_sha" "$dump_dir" || { rm -rf -- "$dump_dir"; return 1; }
  rm -rf -- "$dump_dir"
}

verify_settings() {
  local unit=$1 current expected changed transition=legacy fingerprint_file
  fingerprint_file="$state/$unit.settings"
  if [[ $console == yes && $(property "$unit" WorkingDirectory) == "$new" ]]; then
    transition=target
    fingerprint_file="$state/$unit.console-settings"
  fi
  current=$(settings_fingerprints "$unit" "${2:-no}" "$transition") || fail
  expected=$(<"$fingerprint_file")
  if [[ $current != "$expected" ]]; then
    changed=$(printf '%s\n' "$current" | awk '
      NR == FNR { saved[$1]=$2; next }
      saved[$1] != $2 { print $1 }
    ' "$fingerprint_file" -)
    printf 'Configuration mismatch [%s] properties: %s\n' "$unit" "${changed//$'\n'/ }" >&3
    fail
  fi
}

git_read() {
  bounded 20s runuser -u ubuntu -- env GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0 \
    git --no-optional-locks -c core.fsmonitor=false -c "safe.directory=$1" -C "$1" "$2" "${@:3}"
}

private_input() {
  [[ -f $1 && ! -L $1 && $(stat -c '%u:%a:%h' "$1") == 0:600:1 ]]
}

input_fingerprints() {
  local name
  local -a names=(manifest.json manifest.sig signing.pub signing.sha256 frontend-origin migration.json)
  [[ -d $inputs && ! -L $inputs && $(stat -c '%u:%a' "$inputs") == 0:700 ]] || return 1
  if [[ $console == yes ]]; then
    names+=(console-release-id api.env web.env)
    if [[ -e $inputs/feature-activations.json || -L $inputs/feature-activations.json ]]; then
      names+=(feature-activations.json)
    fi
  fi
  if [[ $phase6 == yes ]]; then
    names+=(baseline.json worker.env)
    if [[ -e $inputs/alerts.env || -L $inputs/alerts.env ]]; then
      names+=(alerts.env)
    fi
  fi
  for name in "${names[@]}"; do
    private_input "$inputs/$name" || return 1
    sha256sum -- "$inputs/$name" || return 1
  done
}

transaction_input_fingerprints() {
  input_fingerprints || return 1
  if [[ -e $state/previous-worker-stopped || -L $state/previous-worker-stopped ]]; then
    private_input "$state/previous-worker-stopped" || return 1
    sha256sum -- "$state/previous-worker-stopped" || return 1
  fi
}

verify_artifacts() {
  local digest origin result
  local -a profile=() config_profile=()
  if [[ $phase6 == yes && $mode != authorize-trust-rotation ]]; then check_release_trust; fi
  input_fingerprints >/dev/null || fail
  digest=$(<"$inputs/signing.sha256")
  origin=$(<"$inputs/frontend-origin")
  [[ $digest =~ ^[a-f0-9]{64}$ ]] || fail
  if [[ $console == yes ]]; then
    local console_id
    console_id=$(<"$inputs/console-release-id")
    [[ $console_id =~ ^${new_sha}-[1-9][0-9]*-[1-9][0-9]*$ && $origin == https://getcloudpilot.in ]] || fail
    profile=(--console-release-id "$console_id")
    if [[ $phase6 == yes ]]; then config_profile=("$new_sha"); fi
    bounded 8s python3 -I "$toolkit/cloudpilot-release-console-config.py" "$inputs" "${config_profile[@]}" || fail
    if [[ $phase6 == yes &&
          ( -e $inputs/alerts.env || -L $inputs/alerts.env ) ]]; then
      step=dedicated-alerts-configuration
      bounded 8s python3 -I -c '
import runpy
import sys
from pathlib import Path

policy = runpy.run_path(sys.argv[1])
policy["validate_alerts"](Path(sys.argv[2]))
' "$toolkit/cloudpilot-release-console-config.py" "$inputs" || fail
    fi
  fi
  if ! result=$(bounded 180s python3 -I "$toolkit/cloudpilot-release-verify.py" verify "$new" \
    "$inputs/manifest.json" "$inputs/manifest.sig" "$inputs/signing.pub" "$digest" \
    --immutable --frontend-origin "$origin" "${profile[@]}"); then
    if [[ $result =~ ^NO-GO\ \[([a-z0-9-]{1,64})\]$ ]]; then
      printf 'Signed artifact verifier refused: %s\n' "${BASH_REMATCH[1]}" >&3
    else
      printf 'Signed artifact verifier timed out or returned no usable diagnostic.\n' >&3
    fi
    fail
  fi
}

migration() {
  local -a profile=()
  if [[ $phase6 == yes ]]; then profile=(--phase6); fi
  local outcome
  # The verifier emits only a fixed stage label. Keep database and subprocess output private.
  outcome=$(timeout --kill-after=3s 230s python3 -I "$toolkit/cloudpilot-release-migrate.py" \
    "$1" "$new" "$inputs/migration.json" "${profile[@]}" 2>&1) || {
    if [[ $outcome =~ ^NO-GO\ \[[a-z0-9-]+\]$ ]]; then printf '%s\n' "$outcome" >&3; fi
    return 1
  }
}

verify_disabled_features() {
  local unit=$1 pid env_list
  pid=$(property "$unit" MainPID) || return 1
  [[ $pid =~ ^[1-9][0-9]*$ ]] || return 1
  env_list=$(unit_env_files "$unit") || return 1
  bounded 8s python3 -I -c '
import sys
from pathlib import Path
import runpy

unit, pid, console, inputs, toolkit, phase6_commit, ops_manifest, env_paths = sys.argv[1:9]
env_paths = env_paths.splitlines()
keys = {
    "cloudpilot-api.service": {b"AWS_INVENTORY_ENABLED", b"MANUAL_RECOVERY_ENABLED", b"AUTO_RECOVERY_ENABLED"},
    "cloudpilot-web.service": {b"PERSONA_ASSISTANT_READ_ONLY"},
    "cloudpilot-worker.service": {b"MANUAL_RECOVERY_ENABLED", b"AUTO_RECOVERY_ENABLED", b"HEALTH_MONITORING_ENABLED", b"INFRASTRUCTURE_BOOT_RECOVERY_ENABLED"},
}[unit]
expected_flags = {key: b"false" for key in keys}
role = unit.removeprefix("cloudpilot-").removesuffix(".service")
if console == "yes":
    config = runpy.run_path(f"{toolkit}/cloudpilot-release-console-config.py")
    try:
        features = runpy.run_path(f"{toolkit}/cloudpilot-release-features.py")
        approved = features["activations"](inputs, phase6_commit or config["PIN"]).get(role, {})
    except (OSError, ValueError, KeyError):
        raise SystemExit(1)
    for name, value in approved.items():
        if name.encode() in keys:
            expected_flags[name.encode()] = value.encode()
entries = [entry.partition(b"=") for entry in Path(f"/proc/{pid}/environ").read_bytes().split(b"\x00")]
for key in keys:
    actual = [value for name, _, value in entries if name == key]
    if key == b"INFRASTRUCTURE_BOOT_RECOVERY_ENABLED" and not actual and expected_flags[key] == b"false":
        continue
    if actual != [expected_flags[key]]:
        raise SystemExit(1)
if console == "yes":
    policy = config
    directory = Path(inputs)
    api, web = policy["validate"](directory, phase6_commit or None)
    worker = policy["worker_values"](directory) if phase6_commit else {}
    expected = {"api": api, "web": web, "worker": worker}[role]
    approved = set(policy["approved_unit_overlays"](role, bool(phase6_commit), ops_manifest))
    ops = policy["unit_overlay_assignments"](
        [path for path in env_paths if path in approved], role, bool(phase6_commit), ops_manifest)
    expected = dict(expected, **ops)
    for name, value in expected.items():
        if [entry for key, _, entry in entries if key == name.encode()] != [value.encode()]:
            raise SystemExit(1)
    flags = {"api": (b"RUNTIME_TRUSTED_LOCAL_ONLY",), "web": (),
             "worker": (b"BUILD_TRUSTED_LOCAL_ONLY", b"RUNTIME_TRUSTED_LOCAL_ONLY")}[role]
    for name in flags:
        values = [entry.lower() for key, _, entry in entries if key == name]
        if values != [b"true"]:
            raise SystemExit(1)
' "$unit" "$pid" "$console" "$inputs" "$toolkit" "$([[ $phase6 == yes ]] && printf '%s' "$new_sha")" "$ops_manifest" "$env_list" || return 1
  [[ $(property "$unit" MainPID) == "$pid" ]] || return 1
}

verify_console_listener() {
  local unit=$1 port group invocation bind
  case $unit in
    cloudpilot-api.service) port=8101 ;;
    cloudpilot-web.service) port=3101 ;;
    *) return 0 ;;
  esac

  [[ $(property "$unit" ActiveState) == active ]] || return 1

  group=$(property "$unit" ControlGroup) || return 1
  invocation=$(property "$unit" InvocationID) || return 1

  [[ $group == "/system.slice/$unit" ]] || return 1
  [[ $invocation =~ ^[0-9a-f]{32}$ ]] || return 1

  bind=$(bounded 5s ss -Hlnpt "sport = :$port") || return 1

  bounded 8s python3 -I -c '
import re
import sys
from pathlib import Path

group, port, output = sys.argv[1:]
lines = output.splitlines()

if len(lines) != 1:
    sys.exit(1)

fields = lines[0].split(None, 5)

if len(fields) != 6 or fields[0] != "LISTEN":
    sys.exit(1)

if fields[3] != f"127.0.0.1:{port}":
    sys.exit(1)

owners = fields[5]
if not re.fullmatch(
    r"users:\(\(\"[^\"\r\n]+\",pid=[1-9][0-9]*,fd=[0-9]+\)"
    r"(?:,\(\"[^\"\r\n]+\",pid=[1-9][0-9]*,fd=[0-9]+\))*\)",
    owners
):
    sys.exit(1)

pids = re.findall(r",pid=([1-9][0-9]*),fd=", owners)
if not pids:
    sys.exit(1)

for pid in set(pids):
    path = Path("/proc") / pid / "cgroup"
    if f"0::{group}" not in path.read_text().splitlines():
        sys.exit(1)
' "$group" "$port" "$bind" || return 1

  [[ $(property "$unit" ActiveState) == active &&
     $(property "$unit" ControlGroup) == "$group" &&
     $(property "$unit" InvocationID) == "$invocation" ]] || return 1

  [[ $(bounded 5s ss -Hlnpt "sport = :$port") == "$bind" ]]
}

check_stage() {
  local status file index_flags started=$SECONDS
  step='release-git-state'
  [[ $(git_read "$old" rev-parse --verify HEAD) == "$old_sha" ]] || fail
  [[ $(git_read "$new" rev-parse --verify HEAD) == "$new_sha" ]] || fail
  status=$(git_read "$new" status --porcelain=v1 --untracked-files=no --ignore-submodules=none)
  [[ -z $status ]] || fail
  index_flags=$(git_read "$new" ls-files -v)
  [[ -n $index_flags && ! $index_flags =~ (^|$'\n')([a-z]|S)' ' ]] || fail
  step='release-build-artifacts'
  for file in apps/api/dist/server.js apps/worker/dist/worker.js apps/web/.next/BUILD_ID; do
    [[ -f $new/$file && -s $new/$file ]] || fail
  done
  if [[ $phase6 == yes ]]; then
    step=dedicated-alerts-artifact
    [[ -f $new/apps/api/dist/alerts-server.js &&
       -s $new/apps/api/dist/alerts-server.js &&
       ! -L $new/apps/api/dist/alerts-server.js ]] || fail
    step=dedicated-alerts-infrastructure
    for file in infrastructure/aws/cloudpilot-alerts-activation.sh \
      infrastructure/aws/dedicated-alerts/cloudpilot-alerts.service.template \
      infrastructure/aws/dedicated-alerts/alerts.env.example \
      infrastructure/aws/dedicated-alerts/database-role.sql \
      infrastructure/aws/dedicated-alerts/database-grants.sql \
      infrastructure/aws/dedicated-alerts/database-locking.sql \
      infrastructure/aws/dedicated-alerts/database-verify.sql \
      infrastructure/nginx/access-restricted-alerts.conf \
      infrastructure/nginx/alerts-dedicated.conf; do
      [[ -f $new/$file && -s $new/$file &&
         ! -L $new/$file ]] || fail
    done
  fi
  step='release-readiness-runtime'
  [[ -f /usr/local/libexec/cloudpilot/readiness.mjs ]] || fail
  if [[ $phase6 == yes && $old_api_port == 8101 ]]; then
    step='console-listener-preflight'
    verify_console_listener cloudpilot-api.service || fail
    verify_console_listener cloudpilot-web.service || fail
  elif [[ $console == yes ]]; then
    local listeners
    step='console-port-quiescence'
    listeners=$(bounded 5s ss -Hlt '( sport = :3101 or sport = :8101 )') || fail
    [[ -z $listeners ]] || fail
  fi
  report_duration 'Staged Git, build and listener checks' "$started"
  step='release-artifact-verification'
  timed 'Signed artifact verification' verify_artifacts
}

verify_hosting_edge() {
  step=workload-nginx-configuration
  bounded 10s nginx -t >/dev/null || fail
  [[ -f /etc/nginx/conf.d/cloudpilot-workloads.conf && ! -L /etc/nginx/conf.d/cloudpilot-workloads.conf &&
     $(stat -c '%u:%a' /etc/nginx/conf.d/cloudpilot-workloads.conf) == 0:644 ]] || fail
}

verify_console_access() {
  if [[ $phase6 == yes && ( -e /etc/nginx/cloudpilot/console-access || -L /etc/nginx/cloudpilot/console-access ||
                            -e /etc/systemd/system/nginx.service.d/90-cloudpilot-console-access.conf ) ]]; then
    local access_manager=/usr/local/libexec/cloudpilot/console-access.py
    step='console-access-integrity'
    [[ -f $access_manager && ! -L $access_manager && $(stat -c '%u:%a:%h' "$access_manager") == 0:644:1 ]] || fail
    bounded 60s python3 -I "$access_manager" verify-live >/dev/null || fail
  fi
}

verify_hosting_gateway() {
  step=workload-gateway
  local socket=/run/cloudpilot-hosting/edge.sock directory=/run/cloudpilot-hosting code attempt
  for ((attempt=1; attempt<=15; attempt++)); do
    if [[ -d $directory && ! -L $directory && $(stat -c '%U:%G:%a' "$directory") == cloudpilot-worker:www-data:2750 &&
          -S $socket && ! -L $socket && $(stat -c '%U:%G:%a' "$socket") == cloudpilot-worker:www-data:660 ]] &&
      code=$(bounded 5s runuser -u www-data -- curl -q --noproxy '*' --proto '=http' --silent \
        --unix-socket "$socket" --connect-timeout 2 --max-time 3 --output /dev/null --write-out '%{http_code}' \
        http://localhost/healthcheck) && [[ $code == 421 ]]; then
      return 0
    fi
    if (( attempt < 15 )); then sleep 2; fi
  done
  fail
}

live_unit() {
  local unit=$1 root=$2 identity pid ids uid gid invocation live_cwd
  identity=${unit%.service}
  [[ $(property "$unit" ActiveState) == active && $(property "$unit" SubState) == running ]] || return 1
  [[ $(property "$unit" User) == "$identity" && $(property "$unit" Group) == "$identity" ]] || return 1
  [[ $(property "$unit" WorkingDirectory) == "$root" && $(property "$unit" NeedDaemonReload) == no ]] || return 1
  invocation=$(property "$unit" InvocationID) || return 1
  pid=$(property "$unit" MainPID) || return 1
  [[ $invocation =~ ^[0-9a-f]{32}$ && $pid =~ ^[1-9][0-9]*$ ]] || return 1
  live_cwd=$(bounded 5s readlink -- "/proc/$pid/cwd") || return 1
  [[ $live_cwd == "$root" || $live_cwd == "$root/"* ]] || return 1
  uid=$(bounded 5s getent -s files passwd "$identity" | cut -d: -f3) || return 1
  gid=$(bounded 5s getent -s files group "$identity" | cut -d: -f3) || return 1
  ids=$(bounded 5s ps -p "$pid" -o euid=,egid= | awk '{print $1 ":" $2}') || return 1
  [[ $uid =~ ^[1-9][0-9]*$ && $gid =~ ^[1-9][0-9]*$ && $ids == "$uid:$gid" ]] || return 1
  [[ $(property "$unit" InvocationID) == "$invocation" && $(property "$unit" MainPID) == "$pid" ]]
}

health() {
  local code
  code=$(bounded 8s curl -q --noproxy '*' --proto '=http' --silent --output /dev/null \
    --connect-timeout 2 --max-time 5 --write-out '%{http_code}' "$1") || return 1
  [[ $code == 200 ]]
}

wait_health() {
  local url=$1 attempt
  for ((attempt=1; attempt<=12; attempt++)); do
    health "$url" && return 0
    if (( attempt < 12 )); then sleep 2; fi
  done
  return 1
}

stop_units() {
  local unit status group
  no_jobs || fail
  for unit in "${stop_order[@]}"; do
    step="stop $unit"
    group=$(property "$unit" ControlGroup)
    status=$(property "$unit" ActiveState)
    if [[ $mode == deploy && $unit == cloudpilot-worker.service && ${previous_worker_stopped:-no} == yes ]]; then
      check_stopped_previous_worker
      continue
    fi
    if [[ $mode == rollback ]]; then
      case $status in
        inactive|failed)
          [[ $(property "$unit" MainPID) == 0 ]] || fail
          empty_cgroup "$group" || fail
          continue
          ;;
        active)
          verify_settings "$unit"
          ;;
        *) fail ;;
      esac
    fi
    bounded 150s systemctl --job-mode=fail stop "$unit" >/dev/null
    [[ $(property "$unit" ActiveState) == inactive && $(property "$unit" MainPID) == 0 ]] || fail
    empty_cgroup "$group" || fail
    status=$(property "$unit" Result)
    [[ $status == success ]] || fail
  done
  no_jobs || fail
}

empty_cgroup() {
  local group=$1
  [[ -z $group ]] && return 0
  [[ $group == /* && $group != / && $group != *..* ]] || return 1
  [[ ! -d /sys/fs/cgroup$group ]] ||
    bounded 5s grep -Fxq 'populated 0' "/sys/fs/cgroup$group/cgroup.events"
}

dependencies_unchanged() {
  [[ $(property docker.service ActiveState) == active &&
     $(property docker.service InvocationID) == "$docker_invocation" &&
     $(property cloudpilot-metadata-early.service ActiveState) == active &&
     $(property cloudpilot-metadata-early.service InvocationID) == "$firewall_invocation" ]]
}

start_units() {
  local root=$1 unit api_port=$old_api_port web_port=$old_web_port
  if [[ $console == yes && $root == "$new" ]]; then api_port=8101; web_port=3101; fi
  for unit in "${start_order[@]}"; do
    step="start $unit"
    dependencies_unchanged || fail
    if [[ $phase6 == yes && $root == "$old" && $unit == cloudpilot-worker.service ]]; then
      check_stopped_previous_worker
      continue
    fi
    [[ $(property "$unit" ActiveState) =~ ^(inactive|failed)$ ]] || fail
    bounded 150s systemctl --job-mode=fail start "$unit" >/dev/null
    live_unit "$unit" "$root" || fail
    if [[ $root == "$new" ]]; then
      step="disabled-features $unit"
      verify_disabled_features "$unit" || fail
    fi
    step="readiness $unit"
    case $unit in
      cloudpilot-api.service) wait_health "http://127.0.0.1:$api_port/api/v1/health/ready" || fail ;;
      cloudpilot-web.service) wait_health "http://127.0.0.1:$web_port/" || fail ;;
    esac
    if [[ $console == yes && $root == "$new" ]]; then
      step="console-listener $unit"
      verify_console_listener "$unit" || fail
    fi
  done
  step=start-postconditions-systemd-jobs
  if ! wait_for_idle_systemd; then
    ctl list-jobs --no-legend --plain >&2 || true
    fail
  fi

  for unit in "${units[@]}"; do
    step="start-postconditions-live $unit"
    if [[ $phase6 == yes && $root == "$old" && $unit == cloudpilot-worker.service ]]; then
      check_stopped_previous_worker
    else
      live_unit "$unit" "$root" || fail
    fi
  done
  if [[ $phase6 == yes && $root == "$new" ]]; then verify_hosting_gateway; fi
}

verify_config() {
  local root=$1 unit
  for unit in "${units[@]}"; do
    step="verify-working-directory $unit"
    [[ $(property "$unit" LoadState) == loaded && $(property "$unit" NeedDaemonReload) == no && \
       $(property "$unit" WorkingDirectory) == "$root" ]] || fail
    step="verify-settings $unit"
    if [[ $root == "$new" ]]; then verify_settings "$unit" yes; else verify_settings "$unit"; fi
  done
}

dropin_record() {
  if [[ $console == yes ]]; then printf '%s/%s.conf' "$state" "$1"; else printf '%s/release.conf' "$state"; fi
}

render_dropin() {
  printf '[Service]\nWorkingDirectory=%s\n' "$new"
  if [[ $console == yes ]]; then
    case $1 in
      cloudpilot-api.service) printf 'EnvironmentFile=%s/api.env\n' "$inputs" ;;
      cloudpilot-web.service)
        printf 'EnvironmentFile=%s/web.env\nExecStart=\n' "$inputs"
        printf 'ExecStart=/usr/bin/node node_modules/next/dist/bin/next start apps/web --hostname 127.0.0.1 --port 3101\n' ;;
      cloudpilot-worker.service)
        if [[ $phase6 == yes ]]; then printf 'EnvironmentFile=%s/worker.env\n' "$inputs"; fi ;;
    esac
  fi
}


previous_override() {
  printf '%s/%s.previous.conf' "$state" "$1"
}

approved_previous_override() {
  local unit=$1 path=$2 previous_state expected

  [[ $phase6 == yes && $old_sha =~ ^[a-f0-9]{40}$ ]] ||
    return 1

  [[ $old == "/home/ubuntu/cloudpilot-releases/$old_sha" ]] ||
    return 1

  previous_state="/var/lib/cloudpilot-release-phase6-$old_sha"

  [[ -d $previous_state && ! -L $previous_state &&
     $(stat -c '%u:%a' "$previous_state") == 0:700 ]] ||
    return 1

  expected="$previous_state/$unit.conf"

  [[ -f $expected && ! -L $expected &&
     $(stat -c '%u:%a' "$expected") == 0:600 &&
     -f $path && ! -L $path &&
     $path -ef $expected ]] || return 1

  grep -Fxq "WorkingDirectory=$old" "$expected"
}

# Resolve the previous approved release overlay from the verified previous
# transaction. Returns the single approved EnvironmentFile path, or nothing
# when the previous release installed no overlay. Any ambiguity fails closed.
approved_previous_overlay() {
  local unit=$1 previous previous_state dropin role expected sum
  local -a env_entries=()

  [[ $phase6 == yes && $console == yes ]] || return 0

  previous=$(previous_override "$unit")
  [[ -f $previous && ! -L $previous ]] || return 0
  approved_previous_override "$unit" "$previous" || return 1

  previous_state="/var/lib/cloudpilot-release-phase6-$old_sha"
  dropin="$previous_state/$unit.conf"
  role=${unit#cloudpilot-}
  role=${role%.service}
  expected="/etc/cloudpilot/release-phase6-$old_sha/$role.env"

  mapfile -t env_entries < <(sed -n 's/^EnvironmentFile=//p' "$dropin")
  if [[ ${#env_entries[@]} -eq 0 ]]; then
    return 0
  fi
  if [[ ${#env_entries[@]} -ne 1 || ${env_entries[0]} != "$expected" ]]; then
    return 1
  fi

  [[ -d ${expected%/*} && ! -L ${expected%/*} &&
     $(stat -c '%u:%a' "${expected%/*}") == 0:700 ]] || return 1
  private_input "$expected" || return 1
  private_input "$previous_state/inputs.sha256" || return 1
  sum=$(sha256sum -- "$expected") || return 1
  grep -Fxq "${sum%% *}  $expected" "$previous_state/inputs.sha256" || return 1
  printf '%s\n' "$expected"
}

record_previous_override() {
  local unit=$1 path previous

  path=$(override "$unit")
  previous=$(previous_override "$unit")

  if [[ -e $path || -L $path ]]; then
    approved_previous_override "$unit" "$path" || fail
    ln -T -- "$path" "$previous"
  fi
}

original_override_matches() {
  local unit=$1 path previous

  path=$(override "$unit")
  previous=$(previous_override "$unit")

  if [[ -e $previous || -L $previous ]]; then
    approved_previous_override "$unit" "$previous" ||
      return 1

    [[ -f $path && ! -L $path && $path -ef $previous ]]
  else
    [[ ! -e $path && ! -L $path ]]
  fi
}

install_candidate_override() {
  local unit=$1 path expected temporary

  path=$(override "$unit")
  expected=$(dropin_record "$unit")

  if [[ -f $path && ! -L $path && $path -ef $expected ]]; then
    return 0
  fi

  original_override_matches "$unit" || fail

  temporary="$path.cloudpilot-new"

  # Resume an interrupted atomic override installation.
  if [[ -e $temporary || -L $temporary ]]; then
    [[ -f $temporary && ! -L $temporary &&
       $temporary -ef $expected ]] || fail
  else
    ln -T -- "$expected" "$temporary"
  fi

  mv -Tf -- "$temporary" "$path"
  sync -f "${path%/*}"
}

restore_previous_override() {
  local unit=$1 path previous expected temporary

  path=$(override "$unit")
  previous=$(previous_override "$unit")
  expected=$(dropin_record "$unit")

  if original_override_matches "$unit"; then
    return 0
  fi

  [[ -f $path && ! -L $path && $path -ef $expected ]] ||
    fail

  if [[ -e $previous || -L $previous ]]; then
    approved_previous_override "$unit" "$previous" || fail

    temporary="$path.cloudpilot-restore"

    # Resume an interrupted atomic override restoration.
    if [[ -e $temporary || -L $temporary ]]; then
      [[ -f $temporary && ! -L $temporary &&
         $temporary -ef $previous ]] || fail
    else
      ln -T -- "$previous" "$temporary"
    fi

    mv -Tf -- "$temporary" "$path"
  else
    rm -- "$path"
  fi

  sync -f "${path%/*}"
}

check_state() {
  step=verify-transaction
  local unit path expected
  [[ -d $state && ! -L $state && $(stat -c '%u:%a' "$state") == 0:700 ]] || fail
  for expected in prepared docker-invocation firewall-invocation fingerprint-key inputs.sha256 "${units[@]/%/.settings}"; do
    [[ -f $state/$expected && ! -L $state/$expected && \
       $(stat -c '%u:%a' "$state/$expected") == 0:600 ]] || fail
  done
  [[ $(<"$state/prepared") == "$release_tag-fingerprint-v2" ]] || fail
  previous_worker_stopped=no
  if [[ -e $state/previous-worker-stopped || -L $state/previous-worker-stopped ]]; then
    [[ $phase6 == yes ]] || fail
    private_input "$state/previous-worker-stopped" || fail
    [[ $(<"$state/previous-worker-stopped") == "$old_sha" ]] || fail
    previous_worker_stopped=yes
  fi
  transaction_input_fingerprints | cmp -s - "$state/inputs.sha256" || fail
  for unit in "${units[@]}"; do
    path=$(override "$unit")
    expected=$(dropin_record "$unit")
    [[ -f $expected && ! -L $expected && $(stat -c '%u:%a' "$expected") == 0:600 ]] || fail
    render_dropin "$unit" | cmp -s - "$expected" || fail
    [[ -f $state/$unit.settings ]] || fail
    if [[ $console == yes ]]; then private_input "$state/$unit.console-settings" || fail; fi
    safe_override_dir "${path%/*}" || fail
    if [[ -e $(previous_override "$unit") ||
          -L $(previous_override "$unit") ]]; then
      approved_previous_override "$unit"         "$(previous_override "$unit")" || fail
    fi
    if ! original_override_matches "$unit"; then
      [[ -f $path && ! -L $path && $path -ef $expected ]] ||
        fail
    fi
  done
}

check_deploy_prepared() {
  check_state
  step=verify-uninterrupted-transaction
  local marker unit
  for marker in interruption-started migration-started migration-verified rollback-verified trust-rotation; do
    [[ ! -e $state/$marker && ! -L $state/$marker ]] || fail
  done
  [[ $(<"$state/docker-invocation") == "$docker_invocation" &&
     $(<"$state/firewall-invocation") == "$firewall_invocation" ]] || fail
  for unit in "${units[@]}"; do original_override_matches "$unit" || fail; done
}

verified_recovery_toolkit() {
  check_release_trust
  if [[ -n $rotation_digest ]]; then
    printf '%s\n' "$rotated_toolkit_digest"
    return
  fi
  local digest
  digest=$(<"$inputs/signing.sha256")
  [[ $digest =~ ^[a-f0-9]{64}$ ]] || return 1
  bounded 30s python3 -I "$toolkit/cloudpilot-release-verify.py" verify-recovery-toolkit \
    "$toolkit" "$new_sha" "$inputs/signing.pub" "$digest"
}

check_release_trust() {
  local step='verify-release-trust' current
  current=$(bounded 45s python3 -I "$toolkit/cloudpilot-release-verify.py" rotation-current \
    "$state" "$inputs" "$new_sha" "$toolkit") || fail
  [[ -z $release_trust || $release_trust == "$current" ]] || fail
  if [[ $current != legacy ]]; then
    [[ $current =~ ^([a-f0-9]{64})\ ([a-f0-9]{64})$ ]] || fail
    rotation_digest=${BASH_REMATCH[1]} rotated_toolkit_digest=${BASH_REMATCH[2]}
  fi
  release_trust=$current
}

require_stopped_units() {
  local unit state_name pid group
  for unit in "${units[@]}"; do
    state_name=$(property "$unit" ActiveState) || fail
    pid=$(property "$unit" MainPID) || fail
    group=$(property "$unit" ControlGroup) || fail
    [[ $state_name =~ ^(inactive|failed)$ && $pid == 0 ]] || fail
    empty_cgroup "$group" || fail
  done
}

verify_migration_recovery_state() {
  local marker unit path
  check_state
  step='verify-migration-recovery-state'
  for marker in interruption-started migration-started; do private_input "$state/$marker" || fail; done
  for marker in migration-verified rollback-verified; do
    [[ ! -e $state/$marker && ! -L $state/$marker ]] || fail
  done
  [[ $(<"$state/docker-invocation") == "$docker_invocation" &&
     $(<"$state/firewall-invocation") == "$firewall_invocation" ]] || fail
  dependencies_unchanged || fail
  wait_for_idle_systemd || fail
  require_stopped_units
  for unit in "${units[@]}"; do
    path=$(override "$unit")
    original_override_matches "$unit" || fail
  done
  [[ $(git_read "$old" rev-parse --verify HEAD) == "$old_sha" ]] || fail
  verify_config "$old"
}

validate_verified_migration() {
  step='verify-migration-receipt'
  local receipt toolkit_digest
  private_input "$state/migration-verified" || fail
  reconciled=no
  if [[ ! -s $state/migration-verified ]]; then
    [[ -z $rotation_digest ]] || fail
    return
  fi
  [[ $phase6 == yes ]] || fail
  receipt=$(<"$state/migration-verified")
  toolkit_digest=$(verified_recovery_toolkit) || fail
  [[ $toolkit_digest =~ ^[a-f0-9]{64}$ && $receipt == "$(recovery_receipt "$toolkit_digest")" ]] || fail
  reconciled=yes
}

recovery_receipt() {
  if [[ -n $rotation_digest ]]; then
    printf 'phase6-rotated-v1 %s %s %s\n' "$new_sha" "$1" "$rotation_digest"
  else
    printf 'phase6-reconciled-v1 %s %s\n' "$new_sha" "$1"
  fi
}

missing_recovery_overrides() {
  local unit path
  for unit in "${units[@]}"; do
    path=$(override "$unit")
    if [[ ! -f $path || $(property "$unit" WorkingDirectory) != "$new" ||
          $(property "$unit" NeedDaemonReload) != no ]]; then return 0; fi
  done
  return 1
}

install_recovered_overrides() {
  local unit root path
  step='resume-recovered-overrides'
  require_stopped_units
  # An interrupted resume may have linked only some recorded overrides. Check
  # the loaded settings against the original or candidate fingerprints before reloading.
  for unit in "${units[@]}"; do
    root=$(property "$unit" WorkingDirectory)
    [[ $(property "$unit" LoadState) == loaded && ( $root == "$old" || $root == "$new" ) ]] || fail
    verify_settings "$unit" yes
  done
  for unit in "${units[@]}"; do
    path=$(override "$unit")
    install_candidate_override "$unit"
  done
  check_state
  step='resume-recovered-reload'
  ctl daemon-reload >/dev/null
  verify_config "$new"
}

if [[ ${1:-} == --console ]]; then
  shift
  console=yes
  release_tag=7403edc
  new_sha=7403edcf92e6aeb40fd39f9ea3f44d0d64864c8e
  new=/home/ubuntu/cloudpilot-releases/7403edc
  state=/var/lib/cloudpilot-release-7403edc
  inputs=/etc/cloudpilot/release-7403edc
elif [[ ${1:-} == --phase6 ]]; then
  step='phase6-profile'
  [[ $# -ge 3 && $EUID == 0 && $2 =~ ^[a-f0-9]{40}$ ]] || fail
  new_sha=$2
  profile_output=$(bounded 8s python3 -I "$toolkit/cloudpilot-release-phase6.py" "$new_sha") || fail
  mapfile -t phase6_profile <<<"$profile_output"
  [[ ${#phase6_profile[@]} == 7 ]] || fail
  release_tag=${phase6_profile[0]}
  inputs=${phase6_profile[1]}
  new=${phase6_profile[2]}
  old_sha=${phase6_profile[3]}
  old=${phase6_profile[4]}
  old_api_port=${phase6_profile[5]}
  old_web_port=${phase6_profile[6]}
  state="/var/lib/cloudpilot-release-$release_tag"
  console=yes
  phase6=yes
  shift 2
fi

case ${1:-} in
  --help)
    printf '%s\n' 'Usage: cloudpilot-release.sh [--console | --phase6 COMMIT] {preflight|deploy|recover-migration|resume|rollback}' \
      '       cloudpilot-release.sh --phase6 COMMIT authorize-trust-rotation PACKAGE APPROVED_SHA256'
    exit 0 ;;
  preflight|deploy|resume|rollback) mode=$1 ;;
  recover-migration) [[ $phase6 == yes ]] || fail; mode=$1 ;;
  authorize-trust-rotation)
    [[ $phase6 == yes && $# == 3 && $2 == /* && $3 =~ ^[a-f0-9]{64}$ ]] || fail
    mode=$1 rotation_package=$2 approved_rotation=$3
    shift 2 ;;
  *) fail ;;
esac
[[ $# == 1 && $EUID == 0 ]] || fail

# Lock the existing directory inode without creating a lock file in preflight.
exec 9</var/lib
step='transaction-lock'
flock -n 9 || fail

# The independently approved ingress generation is host state, shared by all
# application pins. Verify it under the release lock before any transition.
verify_console_access

# Dedicated Alerts must be deactivated before changing releases.
step=dedicated-alerts-interlock
alerts_state=/var/lib/cloudpilot-alerts-activation

[[ ! -e $alerts_state && ! -L $alerts_state ]] || fail

alerts_unit_state=$(property cloudpilot-alerts.service ActiveState)
case "$alerts_unit_state" in
  inactive|failed) ;;
  *) fail ;;
esac

step=systemd-job-baseline
wait_for_idle_systemd || fail
step=dependency-baseline
[[ $(property docker.service ActiveState) == active && \
   $(property cloudpilot-metadata-early.service ActiveState) == active ]] || fail
docker_invocation=$(property docker.service InvocationID)
firewall_invocation=$(property cloudpilot-metadata-early.service InvocationID)
[[ $docker_invocation =~ ^[0-9a-f]{32}$ && $firewall_invocation =~ ^[0-9a-f]{32}$ ]] || fail

if [[ $phase6 == yes && $mode != authorize-trust-rotation ]]; then check_release_trust; fi

if [[ $mode == authorize-trust-rotation ]]; then
  transaction=yes
  verify_migration_recovery_state
  step='verify-rotation-package'
  rotation_preview=$(bounded 45s python3 -I "$toolkit/cloudpilot-release-verify.py" rotation-check \
    "$state" "$inputs" "$new_sha" "$toolkit" "$rotation_package" "$approved_rotation") || fail
  [[ $rotation_preview =~ ^$approved_rotation\ [a-f0-9]{64}$ ]] || fail
  step='authorize-trust-rotation'
  ask "ROTATE-$release_tag-$approved_rotation" 'Confirm the independent approval, signer custody and pinned release artifacts.'
  verify_migration_recovery_state
  step='verify-rotation-application'
  verify_artifacts
  migration closed || fail
  verify_migration_recovery_state
  step='record-trust-rotation'
  [[ $(bounded 45s python3 -I "$toolkit/cloudpilot-release-verify.py" rotation-activate \
    "$state" "$inputs" "$new_sha" "$toolkit" "$rotation_package" "$approved_rotation") == "$rotation_preview" ]] || fail
  printf 'Release trust rotation recorded. Collect fresh evidence before a separately authorized recovery.\n'
elif [[ $mode == recover-migration ]]; then
  transaction=yes
  verify_migration_recovery_state
  step='verify-recovery-toolkit'
  toolkit_digest=$(verified_recovery_toolkit) || fail
  [[ $toolkit_digest =~ ^[a-f0-9]{64}$ ]] || fail
  step='verify-recovery-application'
  verify_artifacts
  check_evidence release
  check_evidence drain
  step='authorize-migration-recovery'
  ask "RECOVER-MIGRATION-$release_tag" 'Confirm the database owner reconciliation, reviewed backup and continued workload containment.'
  verify_migration_recovery_state
  step='verify-reconciled-migration'
  [[ $(verified_recovery_toolkit) == "$toolkit_digest" ]] || fail
  verify_artifacts
  migration closed || fail
  verify_migration_recovery_state
  check_evidence release
  check_evidence drain
  verify_console_access
  step='record-migration-recovery'
  receipt=$(mktemp "$state/.migration-verified.XXXXXXXX")
  recovery_receipt "$toolkit_digest" >"$receipt"
  sync -f "$receipt"
  mv -T -- "$receipt" "$state/migration-verified"
  sync -f "$state"
  printf 'Reconciled migration verified. Services remain stopped. Collect fresh resume evidence before a separate resume.\n'
elif [[ $mode != rollback && $mode != resume ]]; then
  step=release-preconditions
  prepared_retry=no
  if [[ -e $state || -L $state ]]; then
    [[ $phase6 == yes && $mode == deploy ]] || fail
    check_deploy_prepared
    prepared_worker_stopped=$previous_worker_stopped
    prepared_retry=yes
    transaction=yes
  fi
  check_evidence release
  step='release-authorization'
  ask "RELEASE-$release_tag-REVIEWED" 'Confirm the private provenance, configuration, service access and dependency evidence.'
  step='release-stage-verification'
  check_stage
  if [[ $phase6 == yes ]]; then
    check_feature_policy || fail
    timed 'Hosting edge verification' verify_hosting_edge
    step='phase6-baseline'
    baseline_started=$SECONDS
    migration baseline || fail
    report_duration 'Database baseline verification' "$baseline_started"
  fi
  step='previous-override-verification'
  previous_services_started=$SECONDS
  previous_worker_stopped=no
  if [[ $phase6 == yes && $(property cloudpilot-worker.service ActiveState) == inactive ]]; then
    previous_worker_stopped=yes
  fi
  [[ $prepared_retry == no || $previous_worker_stopped == "$prepared_worker_stopped" ]] || fail
  for unit in "${units[@]}"; do
    path=$(override "$unit")
    safe_override_dir "${path%/*}" || fail
    if [[ -e $path || -L $path ]]; then
      approved_previous_override "$unit" "$path" || fail
    fi
    verify_previous_unit "$unit"
  done
  report_duration 'Previous service verification' "$previous_services_started"
  if [[ $mode == preflight ]]; then
    printf 'Local release and previous-unit checks passed. Maintenance drain and activation remain pending.\n'
    exit 0
  fi

  step=drain-and-authorization
  ask "DRAIN-$release_tag-VERIFIED" 'Confirm all producers are blocked and current queue, database, outbox and recovery evidence passes.'
  ask "DEPLOY-$release_tag" 'Confirm production interruption, verified backup, migration, and recorded dependency risk acceptance.'
  step=drain-systemd-jobs
  wait_for_idle_systemd || fail
  previous_services_started=$SECONDS
  for unit in "${units[@]}"; do verify_previous_unit "$unit"; done
  report_duration 'Previous service reverification' "$previous_services_started"
  check_stage

  check_evidence release
  if [[ $phase6 == yes ]]; then
    check_submission_barrier
  else
    check_evidence drain
  fi
  if [[ $prepared_retry == no ]]; then
    preparation_started=$SECONDS
    step=record-transaction
    transaction=yes
    mkdir -m 0700 -- "$state"
    python3 -I -c 'import secrets; print(secrets.token_hex(32))' >"$state/fingerprint-key"
    for unit in "${units[@]}"; do
      step="record-settings $unit"
      record_previous_override "$unit"
      render_dropin "$unit" >"$(dropin_record "$unit")"
      settings_fingerprints "$unit" yes >"$state/$unit.settings"
      if [[ $console == yes ]]; then settings_fingerprints "$unit" yes baseline >"$state/$unit.console-settings"; fi
    done
    step=record-prepared
    printf '%s\n' "$docker_invocation" >"$state/docker-invocation"
    printf '%s\n' "$firewall_invocation" >"$state/firewall-invocation"
    if [[ $previous_worker_stopped == yes ]]; then
      printf '%s\n' "$old_sha" >"$state/previous-worker-stopped"
    fi
    transaction_input_fingerprints >"$state/inputs.sha256" || fail
    printf '%s-fingerprint-v2\n' "$release_tag" >"$state/prepared"
    sync -f "$state"
    report_duration 'Transaction preparation and fingerprints' "$preparation_started"
  fi
  if [[ $phase6 == yes ]]; then
    check_deploy_prepared
    refresh_cutover_drain
    check_deploy_prepared
    step='previous-services-at-cutover'
    for unit in "${units[@]}"; do
      if [[ $unit == cloudpilot-worker.service && $previous_worker_stopped == yes ]]; then
        [[ $(property "$unit" ActiveState) == inactive && $(property "$unit" MainPID) == 0 ]] || fail
      else
        verify_previous_unit "$unit"
      fi
    done
    check_evidence release bound
  else
    check_state
  fi
  check_evidence drain
  step=record-interruption
  dependencies_unchanged || fail
  touch -- "$state/interruption-started"
  sync -f "$state"
  if [[ $phase6 == yes ]]; then
    check_evidence drain bound
    step=interruption-dependencies
    dependencies_unchanged || fail
  fi

  stop_units
  step=migration-baseline
  dependencies_unchanged || fail
  migration baseline || fail
  step=migration-apply
  touch -- "$state/migration-started"
  sync -f "$state"
  migration deploy || fail
  step=migration-postconditions
  migration closed || fail
  touch -- "$state/migration-verified"
  sync -f "$state"
  check_state
  verify_artifacts
  for unit in "${units[@]}"; do
    step="install-override $unit"
    path=$(override "$unit")
    safe_override_dir "${path%/*}" || fail
    install_candidate_override "$unit"
  done
  check_state
  step=deploy-daemon-reload
  ctl daemon-reload >/dev/null
  verify_config "$new"
  check_submission_barrier
  start_units "$new"
  check_submission_barrier
  check_candidate_worker_maintenance
  step=confirm-new-runtime
  ask "HEALTH-$release_tag-VERIFIED" 'Confirm the private post-start worker, dependency, flag, firewall and workload evidence.'
  check_submission_barrier
  check_candidate_worker_maintenance
  for unit in "${units[@]}"; do live_unit "$unit" "$new" || fail; done
  no_jobs || fail
  dependencies_unchanged || fail
  verify_console_access
  printf 'Staged release verified. Keep the transaction directory for rollback. Reopen submissions only as approved.\n'
elif [[ $mode == resume ]]; then
  transaction=yes
  step=resume-preconditions
  [[ $console == yes ]] || fail
  [[ ! -e $state/rollback-verified && ! -L $state/rollback-verified ]] || fail
  check_state
  if [[ $phase6 == yes ]]; then verify_hosting_edge; fi

  step=resume-migration-markers
  for marker in interruption-started migration-started; do
    private_input "$state/$marker" || fail
  done
  private_input "$state/migration-verified" || fail
  validate_verified_migration

  step=resume-dependency-continuity
  [[ $(<"$state/docker-invocation") == "$docker_invocation" &&
     $(<"$state/firewall-invocation") == "$firewall_invocation" ]] || fail

  dependencies_unchanged || fail
  no_jobs || fail

  step=resume-override-integrity
  recovery_install=no
  if [[ $reconciled == yes ]] && missing_recovery_overrides; then
    require_stopped_units
    recovery_install=yes
  else
    for unit in "${units[@]}"; do
      path=$(override "$unit")
      [[ -f $path && ! -L $path && $path -ef $(dropin_record "$unit") ]] || fail
    done

    verify_config "$new"
  fi

  step=resume-artifacts
  verify_artifacts

  step=resume-migration
  migration closed || fail

  step=resume-existing-services
  for unit in "${start_order[@]}"; do
    case $(property "$unit" ActiveState) in
      active)
        live_unit "$unit" "$new" || fail
        verify_disabled_features "$unit" || fail
        verify_console_listener "$unit" || fail
        ;;
      inactive|failed)
        [[ $(property "$unit" MainPID) == 0 ]] || fail
        empty_cgroup "$(property "$unit" ControlGroup)" || fail
        ;;
      *) fail ;;
    esac
  done

  step='resume-authorization'
  ask "RESUME-$release_tag-VERIFIED" 'Confirm reviewed recovery evidence and continued submission isolation.'
  step='resume-authorized-migration'
  migration closed || fail

  check_state
  check_evidence release
  dependencies_unchanged || fail
  no_jobs || fail
  if [[ $phase6 == yes ]]; then check_release_trust; fi
  if [[ $recovery_install == yes ]]; then
    install_recovered_overrides
  fi
  step='resume-prestart-migration'
  migration closed || fail
  if [[ $phase6 == yes ]]; then
    refresh_cutover_drain
    check_state
    check_evidence release bound
  fi
  check_evidence drain
  for unit in "${start_order[@]}"; do
    step="resume-start $unit"
    dependencies_unchanged || fail
    case $(property "$unit" ActiveState) in
      active) ;;
      inactive|failed)
        bounded 150s systemctl --job-mode=fail start "$unit" >/dev/null
        ;;
      *) fail ;;
    esac

    live_unit "$unit" "$new" || fail
    verify_disabled_features "$unit" || fail

    step="resume-readiness $unit"
    case $unit in
      cloudpilot-api.service)
        wait_health "http://127.0.0.1:8101/api/v1/health/ready" || fail ;;
      cloudpilot-web.service)
        wait_health "http://127.0.0.1:3101/" || fail ;;
    esac

    step="resume-listener $unit"
    verify_console_listener "$unit" || fail
  done

  step=resume-postconditions
  check_submission_barrier
  check_candidate_worker_maintenance
  if [[ $phase6 == yes ]]; then verify_hosting_gateway; fi
  migration closed || fail
  no_jobs || fail
  dependencies_unchanged || fail

  step='health-authorization'
  ask "HEALTH-$release_tag-VERIFIED" 'Confirm private post-start worker, dependency, flag, firewall and workload evidence.'
  check_submission_barrier
  check_candidate_worker_maintenance

  for unit in "${units[@]}"; do
    live_unit "$unit" "$new" || fail
    verify_disabled_features "$unit" || fail
    verify_console_listener "$unit" || fail
  done

  no_jobs || fail
  dependencies_unchanged || fail
  verify_console_access
  printf 'Resumed release verified. Keep submissions blocked until approved.\n'
else
  step=rollback-preconditions
  [[ ! -e $state/rollback-verified && ! -L $state/rollback-verified ]] || fail
  transaction=yes
  check_state
  step=rollback-baseline
  [[ $(<"$state/docker-invocation") == "$docker_invocation" &&
     $(<"$state/firewall-invocation") == "$firewall_invocation" ]] || fail
  if [[ ! -e $state/interruption-started && ! -L $state/interruption-started ]]; then
    step=rollback-before-interruption
    for unit in "${units[@]}"; do
      path=$(override "$unit")
      original_override_matches "$unit" || fail
      verify_previous_unit "$unit"
    done
    verify_config "$old"
    printf 'Original service configuration and processes verified. No interruption was recorded. Retain transaction evidence.\n'
    exit 0
  fi
  [[ -f $state/interruption-started && ! -L $state/interruption-started &&
     $(stat -c "%u:%a" "$state/interruption-started") == 0:600 ]] || fail
  [[ $(git_read "$old" rev-parse --verify HEAD) == "$old_sha" ]] || fail
  step='rollback-authorization'
  ask "ROLLBACK-DRAIN-$release_tag-VERIFIED" 'Confirm ingress remains blocked, workloads are drained, and jobs have settled.'
  ask "ROLLBACK-$release_tag-TO-${old_sha:0:7}" 'Confirm production interruption to restore the existing release.'
  check_state
  check_evidence release
  step=rollback-dependencies
  dependencies_unchanged || fail
  if [[ $phase6 == yes ]]; then
    step='rollback-artifacts'
    verify_artifacts
    refresh_cutover_drain
    check_state
    check_evidence release bound
  fi
  check_evidence drain
  stop_units
  step=rollback-migration-state
  if [[ -e $state/migration-started || -L $state/migration-started ]]; then
    private_input "$state/migration-started" || fail
    if [[ -s $state/migration-verified ]]; then
      validate_verified_migration
    else
      private_input "$state/migration-verified" || fail
      [[ -z $rotation_digest ]] || fail
    fi
    migration settled || fail
  else
    migration baseline || fail
  fi
  for unit in "${units[@]}"; do
    step="rollback-remove-override $unit"
    path=$(override "$unit")
    restore_previous_override "$unit"
  done
  step=rollback-daemon-reload
  ctl daemon-reload >/dev/null
  verify_config "$old"
  check_submission_barrier
  start_units "$old"
  check_submission_barrier
  step=confirm-old-runtime
  ask OLD-HEALTH-VERIFIED 'Confirm restored service, dependency, flag, firewall and workload evidence before completing rollback.'
  for unit in "${units[@]}"; do
    if [[ $phase6 == yes && $unit == cloudpilot-worker.service ]]; then
      check_stopped_previous_worker
    else
      live_unit "$unit" "$old" || fail
    fi
  done
  no_jobs || fail
  dependencies_unchanged || fail
  verify_console_access
  step=record-verified-rollback
  touch -- "$state/rollback-verified"
  if [[ $phase6 == yes ]]; then printf 'Previous Worker remains stopped under the sealed barrier.\n'; fi
  printf 'Rollback verified. Keep submissions blocked until the owner approves reopening.\n'
fi
