#!/usr/bin/env bash
# Run as root only in an isolated, disposable Linux VM with systemd PID 1.
# The sourced production fail handler reads step.
# shellcheck disable=SC2034
set -Eeuo pipefail
[[ ${1:-} == --disposable-systemd-vm && $# == 1 && $EUID == 0 ]]
[[ $(cat /proc/1/comm) == systemd ]]
source_script=$(dirname -- "${BASH_SOURCE[0]}")/cloudpilot-release.sh
scratch=$(mktemp -d /run/cloudpilot-integration.XXXXXXXX)
unit="cloudpilot-test-${scratch##*.}.service"
fragment="/run/systemd/system/$unit"
dropin="$fragment.d"
[[ ! -e $fragment && ! -L $fragment && ! -e $dropin && ! -L $dropin ]]
cleanup() {
  local status=$?
  set +e
  systemctl stop "$unit"
  rm -f -- "$dropin/99-cloudpilot-release.conf" "$fragment"
  rmdir -- "$dropin"
  systemctl daemon-reload
  rm -f -- "$scratch/library" "$scratch/fingerprint-key" \
    "$scratch/cloudpilot-release-console-config.py" "$scratch/cloudpilot-release-features.py"
  rmdir -- "$scratch/old" "$scratch/new" "$scratch"
  exit "$status"
}
trap cleanup EXIT
mkdir -- "$dropin" "$scratch/old" "$scratch/new"
sed '/^case \${1:-} in$/,$d' "$source_script" >"$scratch/library"
# The sourced library resolves toolkit-relative helpers from its own
# directory; provide the operational overlay policy next to it.
cp -- "$(dirname -- "$source_script")/cloudpilot-release-console-config.py" \
  "$scratch/cloudpilot-release-console-config.py"
cp -- "$(dirname -- "$source_script")/cloudpilot-release-features.py" \
  "$scratch/cloudpilot-release-features.py"
# shellcheck source=/dev/null
source "$scratch/library"
# Both pins come from the dynamically sourced runner library.
# shellcheck disable=SC2154
[[ $old_sha == b41e226c7605e6431f2116c01ad250b690537789 ]]
# shellcheck disable=SC2154
[[ $new_sha == 0a4afa180bb5a4481548b619606fac031800b4b0 ]]
[[ $new == /home/ubuntu/cloudpilot-releases/0a4afa1 ]]
state=$scratch
old=$scratch/old
new=$scratch/new
override() { printf '%s/99-cloudpilot-release.conf' "$dropin"; }
python3 -I -c 'import secrets; print(secrets.token_hex(32))' >"$state/fingerprint-key"
cat >"$fragment" <<EOF
[Unit]
After=local-fs.target basic.target
[Service]
Type=exec
WorkingDirectory=$old
ExecStartPre=-/usr/bin/false
ExecStart=/usr/bin/sleep 600
ExecStop=/usr/bin/true
EOF
step=integration-start
ctl daemon-reload
ctl start "$unit"
[[ $(property "$unit" ActiveState) == active ]]
running=$(settings_fingerprints "$unit")
[[ $(settings_fingerprints "$unit" yes) == "$running" ]] || fail
step=integration-legacy-rendering
# Reorder actual systemctl records deterministically. The old byte digest was
# sensitive to the enumeration order even when all property values matched.
legacy_view=$(ctl show "$unit" -p ExecStart -p Requires -p After)
legacy_digest() {
  sed -E 's/; (start_time|stop_time|pid|code|status)=[^;}]*//g' | sha256sum
}
[[ $(legacy_digest <<<"$legacy_view") != "$(tac <<<"$legacy_view" | legacy_digest)" ]] || fail
step=integration-stop
ctl stop "$unit"
[[ $(property "$unit" ActiveState) == inactive ]]
stopped=$(settings_fingerprints "$unit")
[[ $running == "$stopped" ]] || fail
step=integration-switch-directory
printf '[Service]\nWorkingDirectory=%s\n' "$new" >"$(override "$unit")"
ctl daemon-reload
[[ $(property "$unit" WorkingDirectory) == "$new" ]] || fail
[[ $(settings_fingerprints "$unit") == "$running" ]] || fail
step=integration-rollback-directory
rm -- "$(override "$unit")"
ctl daemon-reload
[[ $(property "$unit" WorkingDirectory) == "$old" ]] || fail
[[ $(settings_fingerprints "$unit") == "$running" ]] || fail
ctl start "$unit"
[[ $(settings_fingerprints "$unit") == "$running" ]] || fail
ctl stop "$unit"
step=integration-static-drift
sed -i 's/ExecStartPre=-/ExecStartPre=/' "$fragment"
ctl daemon-reload
modified=$(settings_fingerprints "$unit")
[[ $modified != "$running" ]] || fail
[[ $(awk '$1=="ExecStartPreEx" {print $2}' <<<"$modified") != \
   "$(awk '$1=="ExecStartPreEx" {print $2}' <<<"$running")" ]] || fail
printf 'Real systemd fingerprint stable across start, stop and WorkingDirectory reload, and detects command flags.\n'
