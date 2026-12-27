#!/usr/bin/env bash
# Mode-aware public console reachability probe for managed console access.
# Verifies the signed access mode's external contract through the public
# vhost: PUBLIC must serve login/signup and redirect dashboard to login;
# CLOSED/RESTRICTED must not serve the console to an arbitrary client.
set -euo pipefail

manager=/usr/local/libexec/cloudpilot/console-access.py
root=/etc/nginx/cloudpilot/console-access
[[ -f $manager && ! -L $manager ]] || { echo 'NO-GO [console-probe manager]'; exit 1; }
python3 -I "$manager" verify-live >/dev/null || { echo 'NO-GO [console-probe verify-live]'; exit 1; }

mode=$(python3 - "$root/current/package/console-access.json" <<'PY'
import json, sys
print(json.load(open(sys.argv[1]))["mode"])
PY
)
[[ $mode == PUBLIC || $mode == RESTRICTED || $mode == CLOSED ]] || { echo 'NO-GO [console-probe mode]'; exit 1; }

probe() {
  local path=$1
  curl -sS --noproxy '*' --proto '=https' --connect-timeout 5 --max-time 15 \
    -o /dev/null -w '%{http_code}' "https://getcloudpilot.in$path" 2>/dev/null || true
}

login=$(probe /login)
signup=$(probe /signup)
dash=$(probe /dashboard)

echo "console-probe mode=$mode login=$login signup=$signup dashboard=$dash"

if [[ $mode == PUBLIC ]]; then
  [[ $login == 200 && $signup == 200 && ( $dash == 301 || $dash == 302 ) ]] || {
    echo 'NO-GO [console-probe public-contract]'; exit 1; }

  # Static asset regression: the served HTML must reference published CDN
  # assets and the first stylesheet must answer 200 with a CSS MIME type.
  # Fails closed when a release ships HTML whose hashed assets were never
  # uploaded (unstyled login/dashboard). Rehearsal builds are never published
  # to the CDN, so the disposable-runner profile explicitly skips this check.
  if [[ ${CONSOLE_PROBE_ASSETS:-} != skip ]]; then
  asset_url=$(curl -sS --noproxy '*' --proto '=https' --connect-timeout 5 --max-time 15 \
    "https://getcloudpilot.in/login" 2>/dev/null \
    | grep -oE 'https://[^"]+/_next/static/[^"]+\.css' | head -n1 || true)
  [[ -n $asset_url ]] || { echo 'NO-GO [console-probe asset-url]'; exit 1; }
  asset_head=$(curl -sSI --noproxy '*' --proto '=https' --connect-timeout 5 --max-time 15 \
    "$asset_url" 2>/dev/null || true)
  asset_code=$(printf '%s' "$asset_head" | awk 'NR==1{print $2}')
  asset_type=$(printf '%s' "$asset_head" | tr -d '\r' | awk 'tolower($1)=="content-type:"{print $2}' | head -n1)
  [[ $asset_code == 200 && $asset_type == text/css* ]] || {
    echo "NO-GO [console-probe asset-live code=$asset_code type=$asset_type url=$asset_url]"; exit 1; }
  echo "console-probe asset=$asset_url code=$asset_code type=$asset_type"

  js_url=$(curl -sS --noproxy '*' --proto '=https' --connect-timeout 5 --max-time 15 \
    "https://getcloudpilot.in/login" 2>/dev/null \
    | grep -oE 'https://[^"]+/_next/static/[^"]+\.js' | head -n1 || true)
  [[ -n $js_url ]] || { echo 'NO-GO [console-probe asset-js-url]'; exit 1; }
  js_head=$(curl -sSI --noproxy '*' --proto '=https' --connect-timeout 5 --max-time 15 \
    "$js_url" 2>/dev/null || true)
  js_code=$(printf '%s' "$js_head" | awk 'NR==1{print $2}')
  js_type=$(printf '%s' "$js_head" | tr -d '\r' | awk 'tolower($1)=="content-type:"{print $2}' | head -n1)
  [[ $js_code == 200 && $js_type == *javascript* ]] || {
    echo "NO-GO [console-probe asset-js-live code=$js_code type=$js_type url=$js_url]"; exit 1; }
  echo "console-probe asset-js=$js_url code=$js_code type=$js_type"
  else
    echo 'console-probe assets=skipped(rehearsal)'
  fi

  # Platform monitoring must reach the API (401 without a session), not die at
  # the edge. A 404 here means the signed PUBLIC template lost the route.
  mon=$(probe '/api/v1/monitoring/platform/overview')
  [[ $mon == 401 || $mon == 403 ]] || {
    echo "NO-GO [console-probe platform-monitoring code=$mon]"; exit 1; }
  echo "console-probe platform-monitoring=$mon"

  # Platform alert scopes must likewise reach the API, not die at the edge.
  al=$(probe '/api/v1/alerts/platform/overview')
  [[ $al == 401 || $al == 403 || $al == 503 ]] || {
    echo "NO-GO [console-probe platform-alerts code=$al]"; exit 1; }
  echo "console-probe platform-alerts=$al"
else
  [[ $login != 200 && $signup != 200 && $dash != 200 ]] || {
    echo 'NO-GO [console-probe containment-contract]'; exit 1; }
fi
echo "PASS [console-probe $mode]"
