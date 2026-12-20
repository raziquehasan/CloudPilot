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
else
  [[ $login != 200 && $signup != 200 && $dash != 200 ]] || {
    echo 'NO-GO [console-probe containment-contract]'; exit 1; }
fi
echo "PASS [console-probe $mode]"
