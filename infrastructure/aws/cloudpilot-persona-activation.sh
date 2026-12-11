#!/usr/bin/env bash
# Run from the independently approved, root-owned release toolkit.
set +x
set -Eeuo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C

step=invocation
trap 'printf "NO-GO [persona-%s]\n" "$step" >&2' ERR
[[ $EUID == 0 && $# -ge 3 ]]
mode=$1 audience=$2 release=$3
[[ $audience == dashboard || $audience == public ]]
[[ $release =~ ^([a-f0-9]{40})-[1-9][0-9]*-[1-9][0-9]*$ ]]
commit=${BASH_REMATCH[1]}

private_directory() {
  [[ -d $1 && ! -L $1 && $(stat -c '%u:%a' -- "$1") == 0:700 ]]
}

private_file() {
  [[ -f $1 && ! -L $1 && $(stat -c '%u:%a:%h' -- "$1") == 0:600:1 ]]
}

root_directory() {
  local metadata
  [[ -d $1 && ! -L $1 ]]
  metadata=$(stat -c '%u:%a' -- "$1")
  [[ $metadata == 0:* ]] && (( (8#${metadata#*:} & 022) == 0 ))
}

step=lock
exec 9</var/lib
flock -n 9
base=/etc/cloudpilot/persona
destination="$base/$release"
step=directories
root_directory /etc/cloudpilot
if [[ -e $base || -L $base ]]; then root_directory "$base"; fi
if [[ -e $destination || -L $destination ]]; then root_directory "$destination"; fi

if [[ $mode == disable ]]; then
  [[ $# == 3 ]]
  step=disable
  if [[ -d $destination ]]; then
    rm -f -- "$destination/$audience.enabled"
    sync -f "$destination"
  fi
  printf 'PASS [persona-%s-disabled]\n' "$audience"
  exit 0
fi

step=enable-inputs
[[ $mode == enable && $# == 7 ]]
pin=$4 approval=$5 policy=$6 secrets=$7
[[ $pin =~ ^[a-f0-9]{64}$ && $approval =~ ^[a-f0-9]{64}$ && $policy == /* && $secrets == /* ]]
inputs="/etc/cloudpilot/release-phase6-$commit"
application="/home/ubuntu/cloudpilot-releases/$commit"
toolkit=$(dirname -- "$(realpath -- "${BASH_SOURCE[0]}")")
private_directory "$inputs"
private_directory "$secrets"
for name in manifest.json manifest.sig signing.pub signing.sha256 console-release-id; do
  private_file "$inputs/$name" || false
done
[[ $(<"$inputs/signing.sha256") == "$pin" && $(<"$inputs/console-release-id") == "$release" ]]

step=running-web
unit="${CLOUDPILOT_PERSONA_WEB_UNIT:-cloudpilot-web.service}"

case "$unit" in
  cloudpilot-web.service|cloudpilot-web-candidate.service)
    ;;
  *)
    false
    ;;
esac

[[ $(systemctl show "$unit" -p ActiveState --value) == active ]]
[[ $(systemctl show "$unit" -p User --value) == cloudpilot-web &&
   $(systemctl show "$unit" -p Group --value) == cloudpilot-web ]]
pid=$(systemctl show "$unit" -p MainPID --value)
[[ $pid =~ ^[1-9][0-9]*$ && $(readlink "/proc/$pid/cwd") == "$application" &&
   $(stat -c %u "/proc/$pid") == "$(id -u cloudpilot-web)" ]]
verify_web_environment() {
  python3 -I - "$pid" "$release" <<'PY'
import sys
from pathlib import Path

pid, release = sys.argv[1:]
entries = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
required = {
    b"CLOUDPILOT_RELEASE_ID": release.encode("ascii"),
    b"NODE_ENV": b"production",
    b"NEXT_PUBLIC_EDGE": b"true",
    b"API_INTERNAL_URL": b"http://127.0.0.1:8101",
    b"PERSONA_ASSISTANT_READ_ONLY": b"false",
    b"PERSONA_PUBLIC_AGENT_ID": b"",
    b"NEXT_PUBLIC_PERSONA_PUBLIC_AGENT_ID": b"",
}
for name, value in required.items():
    prefix = name + b"="
    if [item[len(prefix):] for item in entries if item.startswith(prefix)] != [value]:
        raise SystemExit(1)
PY
}
verify_web_environment

step=signed-release-verification
receipt=$(timeout --kill-after=3s 180s python3 -I "$toolkit/cloudpilot-release-verify.py" verify \
  "$application" "$inputs/manifest.json" "$inputs/manifest.sig" "$inputs/signing.pub" "$pin" \
  --immutable --console-release-id "$release" --persona-policy "$policy" \
  --persona-approval "$approval" --persona-audience "$audience")

step=credential-material
names=("$audience.credential")
if [[ $audience == public ]]; then names+=(public.session public.redis); fi
for name in "${names[@]}"; do private_file "$secrets/$name" || false; done
python3 -I - "$policy/policy.json" "$secrets" "$audience" <<'PY'
import json
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit

policy, directory, audience = sys.argv[1:]
try:
    approved = json.loads(Path(policy).read_bytes())[audience]
    root = Path(directory)

    def secret(name):
        path = root / name
        if path.stat().st_size > 4096:
            raise ValueError
        return path.read_text(encoding="ascii").strip()

    credential = secret(f"{audience}.credential")
    if not re.fullmatch(re.escape(approved["credentialId"]) + r"\.[A-Za-z0-9_-]+", credential):
        raise ValueError
    if audience == "public":
        redis_url = secret("public.redis")
        redis = urlsplit(redis_url)
        if "?" in redis_url or "#" in redis_url:
            raise ValueError
        if redis.port is not None and not 1 <= redis.port <= 65535:
            raise ValueError
        if (not re.fullmatch(r"[a-f0-9]{64}", secret("public.session"))
                or redis.scheme not in {"rediss", "redis"} or not redis.hostname
                or not redis.username or not redis.password
                or redis.username.lower() == "default"
                or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", redis.username)
                or redis.path not in {"", "/", "/0"}
                or redis.query or redis.fragment
                or redis.scheme == "redis" and redis.hostname not in {"127.0.0.1", "::1", "localhost"}):
            raise ValueError
except (OSError, ValueError, KeyError, TypeError):
    raise SystemExit(1) from None
PY

# Verify dedicated Redis permissions before publishing activation.
if [[ $audience == public ]]; then
  step=redis-acl-verification
  private_file "$secrets/public.redis-admin"
  timeout --kill-after=2s 45s python3 -I \
    "$toolkit/cloudpilot-persona-redis-acl.py" \
    "$secrets/public.redis" "$secrets/public.redis-admin"
fi

step=stage
if [[ ! -d $base ]]; then install -d -o root -g root -m 0755 -- "$base"; fi
if [[ ! -d $destination ]]; then install -d -o root -g cloudpilot-web -m 0750 -- "$destination"; fi
[[ ! -e $destination/$audience.enabled && ! -L $destination/$audience.enabled ]]
stage=$(mktemp -d "$destination/.activate.XXXXXXXX")
cleanup() {
  for name in policy.json policy.sig signing.pub "${names[@]}" receipt; do
    rm -f -- "$stage/$name"
  done
  rmdir -- "$stage"
}
trap cleanup EXIT

install -o root -g cloudpilot-web -m 0640 -- "$policy/policy.json" "$policy/policy.sig" "$inputs/signing.pub" "$stage/"
[[ $(sha256sum <"$stage/policy.json") == "$approval  -" && $(sha256sum <"$stage/signing.pub") == "$pin  -" ]]
openssl dgst -sha256 -verify "$stage/signing.pub" -signature "$stage/policy.sig" "$stage/policy.json" >/dev/null
for name in policy.json policy.sig signing.pub; do
  if [[ -e $destination/$name || -L $destination/$name ]]; then
    [[ -f $destination/$name && ! -L $destination/$name ]]
    cmp -s -- "$stage/$name" "$destination/$name" || false
  else
    mv -T -- "$stage/$name" "$destination/$name"
  fi
done
for name in "${names[@]}"; do
  install -o root -g cloudpilot-web -m 0640 -- "$secrets/$name" "$stage/$name"
  mv -T -- "$stage/$name" "$destination/$name"
done
printf '%s\n' "$receipt" >"$stage/receipt"
chown root:cloudpilot-web "$stage/receipt"
chmod 0640 "$stage/receipt"
runuser -u cloudpilot-web -- test -r "$destination/$audience.credential"
[[ $(systemctl show "$unit" -p MainPID --value) == "$pid" && $(readlink "/proc/$pid/cwd") == "$application" ]]
step=running-web
verify_web_environment
step=publish
mv -T -- "$stage/receipt" "$destination/$audience.enabled"
sync -f "$destination"
printf 'PASS [persona-%s-enabled]\n' "$audience"
