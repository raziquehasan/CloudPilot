#!/usr/bin/env bash
# Run from an independently approved root-owned release toolkit.

set +x
set -Eeuo pipefail
umask 077

export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C

step=invocation

trap 'printf "NO-GO [alerts-%s]\n" "$step" >&2' ERR

[[ $EUID == 0 && $# == 3 ]]

mode=$1
release=$2
pin=$3

[[ $mode =~ ^(preflight|start|cutover|restore|stop)$ ]]
[[ $release =~ ^([a-f0-9]{40})-[1-9][0-9]*-[1-9][0-9]*$ ]]

commit=${BASH_REMATCH[1]}

[[ $pin =~ ^[a-f0-9]{64}$ ]]

inputs="/etc/cloudpilot/release-phase6-$commit"
application="/home/ubuntu/cloudpilot-releases/$commit"
toolkit=$(dirname -- "$(realpath -- "${BASH_SOURCE[0]}")")

private_directory() {
    [[ -d $1 && ! -L $1 &&
       $(stat -c '%u:%a' -- "$1") == 0:700 ]]
}

private_file() {
    [[ -f $1 && ! -L $1 &&
       $(stat -c '%u:%a:%h' -- "$1") == 0:600:1 ]]
}

root_directory() {
    local metadata
    [[ -d $1 && ! -L $1 ]] || return 1
    metadata=$(stat -c '%u:%a' -- "$1")
    [[ $metadata == 0:* ]] &&
        (( (8#${metadata#*:} & 022) == 0 ))
}

step=exclusive-lock

exec 9</var/lib
flock -n 9

step=release-directories

root_directory /etc/cloudpilot
root_directory /home/ubuntu/cloudpilot-releases
root_directory "$application"
root_directory "$toolkit"

private_directory "$inputs"

step=private-inputs

for name in manifest.json manifest.sig signing.pub \
    signing.sha256 console-release-id alerts.env; do
    private_file "$inputs/$name"
done

[[ $(<"$inputs/signing.sha256") == "$pin" ]]
[[ $(<"$inputs/console-release-id") == "$release" ]]

step=signed-release

timeout --kill-after=3s 180s python3 -I \
    "$toolkit/cloudpilot-release-verify.py" verify \
    "$application" \
    "$inputs/manifest.json" \
    "$inputs/manifest.sig" \
    "$inputs/signing.pub" \
    "$pin" \
    --immutable \
    --console-release-id "$release" >/dev/null

step=alerts-configuration

timeout --kill-after=2s 8s python3 -I -c '
import runpy
import sys
from pathlib import Path

policy = runpy.run_path(sys.argv[1])
policy["validate_alerts"](Path(sys.argv[2]))
' "$application/infrastructure/aws/cloudpilot-release-console-config.py" "$inputs"

step=required-artifacts

files=(
    apps/api/dist/alerts-server.js
    infrastructure/aws/cloudpilot-alerts-activation.sh
    infrastructure/aws/dedicated-alerts/cloudpilot-alerts.service.template
    infrastructure/aws/dedicated-alerts/alerts.env.example
    infrastructure/aws/dedicated-alerts/database-role.sql
    infrastructure/aws/dedicated-alerts/database-grants.sql
    infrastructure/aws/dedicated-alerts/database-locking.sql
    infrastructure/aws/dedicated-alerts/database-verify.sql
    infrastructure/nginx/access-restricted-alerts.conf
    infrastructure/nginx/alerts-dedicated.conf
)

for name in "${files[@]}"; do
    [[ -f $application/$name &&
       -s $application/$name &&
       ! -L $application/$name ]]
done

printf 'PASS [alerts-signed-release]\n'
printf 'PASS [alerts-configuration]\n'
printf 'PASS [alerts-required-artifacts]\n'

if [[ $mode == preflight ]]; then
    printf 'PASS [alerts-preflight-only]\n'
    exit 0
fi

unit=cloudpilot-alerts.service
unit_path=/etc/systemd/system/$unit
state=/var/lib/cloudpilot-alerts-activation

confirm() {
    local answer
    printf 'Type %s to continue: ' "$1" >&2
    read -r -t 300 answer </dev/tty
    [[ $answer == "$1" ]]
}

ctl() {
    timeout --kill-after=5s 60s systemctl "$@"
}

prop() {
    ctl show "$unit" --property="$1" --value
}


verify_port_free() {
    local listeners
    listeners=$(ss -Hlnpt 'sport = :8102') || return 1
    [[ -z $listeners ]]
}

verify_listener() {
    local pid=$1 listeners

    listeners=$(ss -Hlnpt 'sport = :8102') || return 1

    [[ $(printf '%s\n' "$listeners" | wc -l) == 1 ]] || return 1

    [[ $(awk '{print $4}' <<<"$listeners") == 127.0.0.1:8102 ]] ||
        return 1

    [[ $listeners == *"pid=$pid,"* ]] || return 1

    [[ $(prop ControlGroup) == /system.slice/cloudpilot-alerts.service ]] ||
        return 1

    grep -Fxq \
        '0::/system.slice/cloudpilot-alerts.service' \
        "/proc/$pid/cgroup"
}

ready() {
    local attempt pid
    for attempt in {1..15}; do
        if [[ $(prop ActiveState) == active ]]; then
            pid=$(prop MainPID)

            if [[ $pid =~ ^[1-9][0-9]*$ ]] &&
               verify_listener "$pid" &&
               [[ $(readlink -f "/proc/$pid/cwd") == "$application" ]] &&
               [[ $(ps -o user:32= -p "$pid" | xargs) == cloudpilot-alerts ]] &&
               [[ $(curl --noproxy '*' -fsS --max-time 5 \
                   -o /dev/null -w '%{http_code}' \
                   http://127.0.0.1:8102/internal/health/ready) == 200 ]]; then
                return 0
            fi
        fi
        sleep 2
    done
    return 1
}


verify_primary() {
    local primary=cloudpilot-api.service pid

    [[ $(ctl show "$primary" -p ActiveState --value) == active ]] ||
        return 1

    [[ $(ctl show "$primary" -p WorkingDirectory --value) == "$application" ]] ||
        return 1

    pid=$(ctl show "$primary" -p MainPID --value)

    [[ $pid =~ ^[1-9][0-9]*$ ]] || return 1

    python3 -I -c '
import sys
from pathlib import Path

values = Path("/proc", sys.argv[1], "environ").read_bytes().split(b"\0")

for key, expected in (
    (b"API_RUNTIME_PROFILE", b"primary"),
    (b"DEDICATED_ALERTS_API_ENABLED", b"true"),
):
    matches = [
        value.split(b"=", 1)[1]
        for value in values
        if value.startswith(key + b"=")
    ]
    if matches != [expected]:
        sys.exit(1)
' "$pid" || return 1

    local status

    status=$(curl --noproxy '*' -sS --max-time 5 \
        -o /dev/null -w '%{http_code}' \
        http://127.0.0.1:8101/api/v1/alerts/overview) ||
        return 1

    [[ $status == 404 ]] || return 1

    [[ $(ctl show "$primary" -p MainPID --value) == "$pid" ]] ||
        return 1

    return 0
}

verify_primary_recovered() {
    local primary=cloudpilot-api.service pid status

    [[ $(ctl show "$primary" -p ActiveState --value) == active ]] ||
        return 1

    pid=$(ctl show "$primary" -p MainPID --value) || return 1
    [[ $pid =~ ^[1-9][0-9]*$ ]] || return 1

    python3 -I -c '
import sys
from pathlib import Path

values = Path("/proc", sys.argv[1], "environ").read_bytes().split(b"\0")

for key, allowed in (
    (b"API_RUNTIME_PROFILE", [b"primary"]),
    (b"DEDICATED_ALERTS_API_ENABLED", [b"false"]),
):
    matches = [
        value.split(b"=", 1)[1]
        for value in values
        if value.startswith(key + b"=")
    ]
    if matches and matches != allowed:
        sys.exit(1)
' "$pid" || return 1

    status=$(curl --noproxy '*' -sS --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:8101/api/v1/alerts/overview) ||
        return 1

    [[ $status == 401 ]] || return 1

    [[ $(ctl show "$primary" -p MainPID --value) == "$pid" ]] ||
        return 1

    return 0
}

routing=/etc/nginx/cloudpilot/access-closed.conf
legacy="$application/infrastructure/nginx/access-restricted.conf"
dedicated="$application/infrastructure/nginx/access-restricted-alerts.conf"
closed="$application/infrastructure/nginx/access-closed.conf"

routing_file_safe() {
    [[ -f $routing && ! -L $routing &&
       $(stat -c '%u:%a:%h' "$routing") == 0:644:1 ]]
}

publish_routing() {
    local candidate=$1 temporary

    routing_file_safe || return 1
    [[ -f $candidate && ! -L $candidate ]] || return 1

    timeout 15s systemctl is-active --quiet nginx || return 1

    temporary=$(mktemp "${routing%/*}/.alerts-routing.XXXXXXXX") ||
        return 1

    if ! install -o root -g root -m 0644 "$candidate" "$temporary" ||
       ! sync -f "$temporary" ||
       ! mv -Tf -- "$temporary" "$routing"; then
        rm -f -- "$temporary"
        return 1
    fi

    sync -f "${routing%/*}" || return 1

    timeout 15s nginx -t || return 1
    timeout 30s systemctl reload nginx || return 1
    timeout 15s systemctl is-active --quiet nginx || return 1
    cmp -s "$routing" "$candidate" || return 1

    return 0
}


verify_activation_state() {
    private_directory "$state" || return 1
    private_file "$state/release-id" || return 1
    [[ $(<"$state/release-id") == "$release" ]] || return 1
    return 0
}

if [[ $mode == cutover ]]; then
    step=cutover-preconditions

    # Managed console routing uses its separately signed access approval.
    # The legacy writer must never replace that independently approved route.
    [[ ! -e /etc/nginx/cloudpilot/console-access && ! -L /etc/nginx/cloudpilot/console-access ]]

    verify_activation_state
    private_file "$state/service-ready"

    root_directory /etc/nginx/cloudpilot
    routing_file_safe

    [[ ! -e $state/routing.previous &&
       ! -L $state/routing.previous ]]

    # Alerts cutover must not reopen closed ingress.
    cmp -s "$routing" "$legacy"

    ready
    verify_primary

    step=authorize-cutover
    confirm "CUTOVER-ALERTS-$release"

    step=record-routing
    install -m 0600 "$routing" "$state/routing.previous"
    touch "$state/cutover-started"
    sync -f "$state"

    step=publish-dedicated-routing

    if ! publish_routing "$dedicated"; then
        if ! publish_routing "$closed"; then
            printf 'CRITICAL: Ingress closure failed; operator recovery required.\n' >&2
            exit 1
        fi
        printf 'NO-GO: Cutover failed; closed configuration published.\n' >&2
        exit 1
    fi

    if ! ready || ! verify_primary; then
        if ! publish_routing "$closed"; then
            printf 'CRITICAL: Ingress closure failed; operator recovery required.\n' >&2
            exit 1
        fi
        printf 'NO-GO: Post-cutover checks failed; closed configuration published.\n' >&2
        exit 1
    fi

    touch "$state/cutover-complete"
    sync -f "$state"

    printf 'PASS [alerts-routing-cutover]\n'
    exit 0
fi

if [[ $mode == restore ]]; then
    step=restore-preconditions

    [[ ! -e /etc/nginx/cloudpilot/console-access && ! -L /etc/nginx/cloudpilot/console-access ]]

    verify_activation_state
    private_file "$state/routing.previous"

    root_directory /etc/nginx/cloudpilot
    routing_file_safe

    # Recovery also covers interruption before routing publication.
    cmp -s "$routing" "$dedicated" ||
        cmp -s "$routing" "$closed" ||
        cmp -s "$routing" "$legacy"

    step=authorize-restore
    confirm "RESTORE-ALERTS-$release"

    step=close-ingress
    publish_routing "$closed"

    touch "$state/routing-restored"
    sync -f "$state"

    printf 'PASS [alerts-ingress-closed]\n'
    printf 'Primary API rollback and ingress reopening require separate approval.\n'
    exit 0
fi

if [[ $mode == start ]]; then
    step=service-identity

    getent passwd cloudpilot-alerts >/dev/null
    getent group cloudpilot-alerts >/dev/null

    [[ $(id -u cloudpilot-alerts) != 0 ]]
    [[ $(id -gn cloudpilot-alerts) == cloudpilot-alerts ]]
    [[ $(id -Gn cloudpilot-alerts) == cloudpilot-alerts ]]

    step=service-conflicts

    [[ ! -e $state && ! -L $state ]]
    [[ ! -e $unit_path && ! -L $unit_path ]]
    [[ $(prop LoadState) == not-found ]]
    verify_port_free

    step=authorize-start
    confirm "START-ALERTS-$release"

    step=record-state
    mkdir -m 0700 -- "$state"
    printf '%s\n' "$release" >"$state/release-id"

    step=render-unit
    template="$application/infrastructure/aws/dedicated-alerts/cloudpilot-alerts.service.template"

    sed \
        -e "s|@RELEASE_ROOT@|$application|g" \
        -e "s|@ALERTS_ENV_FILE@|$inputs/alerts.env|g" \
        "$template" >"$state/$unit"

    chmod 0600 "$state/$unit"

    timeout 30s systemd-analyze verify "$state/$unit"

    sync -f "$state"

    step=install-unit
    ln -T -- "$state/$unit" "$unit_path"

    ctl daemon-reload

    step=start-service
    ctl --job-mode=fail start "$unit"

    step=service-readiness

    if ! ready; then
        ctl stop "$unit"
        printf 'NO-GO: Readiness failed. State retained for recovery.\n' >&2
        exit 1
    fi

    touch "$state/service-ready"
    sync -f "$state"

    printf 'PASS [alerts-service-ready]\n'
    printf 'Nginx routing has not been changed.\n'

else
    step=stop-preconditions

    private_directory "$state"
    private_file "$state/release-id"

    [[ $(<"$state/release-id") == "$release" ]]

    [[ -f $state/$unit && ! -L $state/$unit ]]

    if [[ -e $unit_path || -L $unit_path ]]; then
        [[ ! -L $unit_path && $unit_path -ef $state/$unit ]]
    fi


    step=routing-safety

    nginx_config=$(timeout 15s nginx -T 2>&1)

    if grep -Eq '127\.0\.0\.1:8102|access-restricted-alerts\.conf' \
        <<<"$nginx_config"; then
        printf 'NO-GO: Restore ingress routing before stopping Alerts.\n' >&2
        exit 1
    fi

    unset nginx_config

    if [[ -e $state/cutover-started ]]; then
        private_file "$state/routing-restored"
        cmp -s "$routing" "$closed"
    fi

    step=authorize-stop

    confirm "STOP-ALERTS-$release"

    step=stop-service

    ctl stop "$unit"

    [[ $(prop ActiveState) == inactive ]]
    [[ $(prop MainPID) == 0 ]]


    step=remove-managed-unit

    if [[ -e $unit_path || -L $unit_path ]]; then
        [[ ! -L $unit_path && $unit_path -ef $state/$unit ]]
        rm -- "$unit_path"
    fi

    ctl daemon-reload

    [[ $(prop LoadState) == not-found ]]

    step=verify-service-stopped

    verify_port_free

    touch "$state/service-stopped"
    sync -f "$state"

    printf 'PASS [alerts-service-stopped]\n'
    step=retain-activation-state

    # Preserve the release interlock until primary recovery is verified.
    printf 'PASS [alerts-service-stopped-state-retained]\n'
    if verify_primary_recovered; then
        printf 'PASS [alerts-primary-recovery-preliminary]\n'
        printf 'Authenticated recovery verification remains required.\n'
    else
        printf 'PENDING [alerts-primary-recovery]\n'
    fi

    printf 'Activation record retained; interlock remains enforced.\n'
    exit 0
fi
