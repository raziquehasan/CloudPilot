#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
unset CDPATH

old=/home/ubuntu/CloudPilot
new=/home/ubuntu/cloudpilot-releases/9bf5b11
old_sha=b41e226c7605e6431f2116c01ad250b690537789
new_sha=9bf5b11dfb0cbfa237466556a93929417064908a
state=/var/lib/cloudpilot-release-5.8.3b
units=(cloudpilot-api.service cloudpilot-web.service cloudpilot-worker.service)
stop_order=(cloudpilot-web.service cloudpilot-api.service cloudpilot-worker.service)
start_order=(cloudpilot-api.service cloudpilot-web.service cloudpilot-worker.service)
step=initialization
transaction=no

fail() {
  printf 'NO-GO [%s]\n' "$step"  >&3
  if [[ $transaction == yes ]]; then
    printf 'Keep submissions blocked. Verify systemd jobs have settled and follow the rollback runbook.\n'  >&3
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
override() { printf '/etc/systemd/system/%s.d/99-cloudpilot-release.conf' "$1"; }

safe_override_dir() {
  local dir=$1 metadata owner mode device
  [[ -d $dir && ! -L $dir ]] || return 1
  metadata=$(stat -c '%u:%a:%d' -- "$dir") || return 1
  IFS=: read -r owner mode device <<<"$metadata"
  [[ $owner == 0 && $mode =~ ^[0-7]{3,4}$ && $device == "$(stat -c '%d' /var/lib)" ]] || return 1
  (( (8#$mode & 0022) == 0 ))
}

ask() {
  local entered
  printf '%s\nType %s within 300 seconds: ' "$2" "$1"  >&3
  IFS= read -r -t 300 entered </dev/tty || fail
  [[ $entered == "$1" ]] || fail
}

no_jobs() {
  local jobs
  jobs=$(ctl list-jobs --no-legend --plain) || return 1
  [[ -z $jobs || $jobs == "No jobs running." ]]
}

# Compare privileged settings without writing their contents to disk.
settings_digest() {
  ctl show "$1" -p FragmentPath -p User -p Group -p SupplementaryGroups \
    -p EnvironmentFiles -p PassEnvironment -p UnsetEnvironment \
    -p ExecStartPre -p ExecStart -p ExecStartPost -p ExecStop -p ExecStopPost \
    -p Requires -p Wants -p After -p Before -p BindsTo -p PartOf \
    -p NoNewPrivileges -p StateDirectory -p StateDirectoryMode -p UMask \
    -p Restart -p KillMode -p KillSignal -p TimeoutStartUSec -p TimeoutStopUSec |
    # These Exec properties also contain per-invocation status fields.
    sed -E 's/; (start_time|stop_time|pid|code|status)=[^;}]*//g' |
    sha256sum | cut -d ' ' -f1
}

git_read() {
  bounded 20s runuser -u ubuntu -- env GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0 \
    git --no-optional-locks -c core.fsmonitor=false -C "$1" "$2" "${@:3}"
}

check_stage() {
  local status file index_flags
  [[ $(git_read "$old" rev-parse --verify HEAD) == "$old_sha" ]] || fail
  [[ $(git_read "$new" rev-parse --verify HEAD) == "$new_sha" ]] || fail
  status=$(git_read "$new" status --porcelain=v1 --untracked-files=no --ignore-submodules=none)
  [[ -z $status ]] || fail
  index_flags=$(git_read "$new" ls-files -v)
  [[ -n $index_flags && ! $index_flags =~ (^|$'\n')([a-z]|S)' ' ]] || fail
  for file in apps/api/dist/server.js apps/worker/dist/worker.js apps/web/.next/BUILD_ID; do
    [[ -f $new/$file && -s $new/$file ]] || fail
  done
  [[ -f /usr/local/libexec/cloudpilot/readiness.mjs ]] || fail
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

stop_units() {
  local unit status group
  no_jobs || fail
  for unit in "${stop_order[@]}"; do
    step="stop $unit"
    group=$(property "$unit" ControlGroup)
    if [[ $mode == rollback && $(property "$unit" ActiveState) == failed && $(property "$unit" MainPID) == 0 ]]; then
      empty_cgroup "$group" || fail
      continue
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

start_units() {
  local root=$1 unit
  for unit in "${start_order[@]}"; do
    step="start $unit"
    [[ $(property docker.service ActiveState) == active && \
       $(property docker.service InvocationID) == "$docker_invocation" && \
       $(property cloudpilot-metadata-early.service ActiveState) == active ]] || fail
    [[ $(property "$unit" ActiveState) =~ ^(inactive|failed)$ ]] || fail
    bounded 150s systemctl --job-mode=fail start "$unit" >/dev/null
    live_unit "$unit" "$root" || fail
    case $unit in
      cloudpilot-api.service) health http://127.0.0.1:8000/api/v1/health/ready || fail ;;
      cloudpilot-web.service) health http://127.0.0.1:3000/ || fail ;;
    esac
  done
  no_jobs || fail
  for unit in "${units[@]}"; do live_unit "$unit" "$root" || fail; done
}

verify_config() {
  local root=$1 unit
  for unit in "${units[@]}"; do
    [[ $(property "$unit" LoadState) == loaded && $(property "$unit" NeedDaemonReload) == no && \
       $(property "$unit" WorkingDirectory) == "$root" ]] || fail
    [[ $(settings_digest "$unit") == "$(<"$state/$unit.settings")" ]] || fail
  done
}

check_state() {
  local unit path expected
  [[ -d $state && ! -L $state && $(stat -c '%u:%a' "$state") == 0:700 ]] || fail
  for expected in prepared release.conf docker-invocation "${units[@]/%/.settings}"; do
    [[ -f $state/$expected && ! -L $state/$expected && \
       $(stat -c '%u:%a' "$state/$expected") == 0:600 ]] || fail
  done
  printf '[Service]\nWorkingDirectory=%s\n' "$new" | cmp -s - "$state/release.conf" || fail
  for unit in "${units[@]}"; do
    path=$(override "$unit")
    [[ -f $state/$unit.settings ]] || fail
    safe_override_dir "${path%/*}" || fail
    if [[ -e $path || -L $path ]]; then
      [[ ! -L $path && $path -ef $state/release.conf ]] || fail
    fi
  done
}

case ${1:-} in
  --help) printf 'Usage: cloudpilot-release.sh {preflight|deploy|rollback}\n'; exit 0 ;;
  preflight|deploy|rollback) mode=$1 ;;
  *) fail ;;
esac
[[ $# == 1 && $EUID == 0 ]] || fail

# Lock the existing directory inode without creating a lock file in preflight.
exec 9</var/lib
flock -n 9 || fail
step=systemd-job-baseline
no_jobs || fail
step=dependency-baseline
[[ $(property docker.service ActiveState) == active && \
   $(property cloudpilot-metadata-early.service ActiveState) == active ]] || fail
docker_invocation=$(property docker.service InvocationID)
[[ $docker_invocation =~ ^[0-9a-f]{32}$ ]] || fail

if [[ $mode != rollback ]]; then
  step=release-preconditions
  [[ ! -e $state && ! -L $state ]] || fail
  ask RELEASE-REVIEWED 'Confirm the private provenance, configuration, service access and dependency evidence in the runbook.'
  check_stage
  for unit in "${units[@]}"; do
    path=$(override "$unit")
    safe_override_dir "${path%/*}" || fail
    [[ ! -e $path && ! -L $path ]] || fail
    live_unit "$unit" "$old" || fail
  done
  if [[ $mode == preflight ]]; then
    printf 'Local release and running-unit checks passed. Maintenance drain and activation remain pending.\n'
    exit 0
  fi

  step=drain-and-authorization
  ask DRAIN-VERIFIED 'Confirm all producers are blocked and current queue, database, outbox and recovery evidence passes.'
  ask DEPLOY-9bf5b11 'Confirm production interruption and recorded dependency risk acceptance.'
  no_jobs || fail
  for unit in "${units[@]}"; do live_unit "$unit" "$old" || fail; done
  check_stage

  step=record-transaction
  transaction=yes
  mkdir -m 0700 -- "$state"
  printf '[Service]\nWorkingDirectory=%s\n' "$new" >"$state/release.conf"
  for unit in "${units[@]}"; do settings_digest "$unit" >"$state/$unit.settings"; done
  printf '%s\n' "$docker_invocation" >"$state/docker-invocation"
  touch -- "$state/prepared"

  stop_units
  step=install-release-overrides
  for unit in "${units[@]}"; do ln -T -- "$state/release.conf" "$(override "$unit")"; done
  ctl daemon-reload >/dev/null
  verify_config "$new"
  start_units "$new"
  step=confirm-new-runtime
  ask NEW-HEALTH-VERIFIED 'Confirm the private post-start worker, dependency, flag, firewall and workload evidence.'
  for unit in "${units[@]}"; do live_unit "$unit" "$new" || fail; done
  no_jobs || fail
  printf 'Staged release verified. Keep the transaction directory for rollback. Reopen submissions only as approved.\n'
else
  step=rollback-preconditions
  [[ ! -e $state/rollback-verified && ! -L $state/rollback-verified ]] || fail
  transaction=yes
  check_state
  [[ -f $state/docker-invocation && "$(<"$state/docker-invocation")" == "$docker_invocation" ]] || fail
  [[ $(git_read "$old" rev-parse --verify HEAD) == "$old_sha" ]] || fail
  ask ROLLBACK-DRAIN-VERIFIED 'Confirm ingress remains blocked, workloads are drained, jobs have settled, and the old release is safe to start.'
  ask ROLLBACK-b41e226 'Confirm production interruption to restore the existing release.'
  check_state
  for unit in "${units[@]}"; do
    [[ $(settings_digest "$unit") == "$(<"$state/$unit.settings")" ]] || fail
  done
  stop_units
  step=remove-owned-overrides
  for unit in "${units[@]}"; do
    path=$(override "$unit")
    if [[ -e $path || -L $path ]]; then
      [[ ! -L $path && $path -ef $state/release.conf ]] || fail
      rm -- "$path"
    fi
  done
  ctl daemon-reload >/dev/null
  verify_config "$old"
  start_units "$old"
  step=confirm-old-runtime
  ask OLD-HEALTH-VERIFIED 'Confirm old worker, dependency, flag, firewall and workload evidence before completing rollback.'
  for unit in "${units[@]}"; do live_unit "$unit" "$old" || fail; done
  no_jobs || fail
  step=record-verified-rollback
  touch -- "$state/rollback-verified"
  printf 'Rollback verified. Keep submissions blocked until the owner approves reopening.\n'
fi
