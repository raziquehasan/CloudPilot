#!/bin/bash
# CloudPilot BuildKit health watchdog.
#
# Runs every WATCHDOG_INTERVAL_SECONDS via
# cloudpilot-buildkit-health.timer. Starts an already failed, idle
# cloudpilot-buildkit-patched.service ONLY when ALL of
# the following hold:
#
#   1. The BuildKit socket is missing or the daemon is
#      not answering a buildctl debug call, and systemd confirms the
#      unit failed with no active process or pending job. A missing
#      socket can also occur during a normal startup or shutdown.
#   2. No build activity can be observed: no runc/
#      buildkit worker processes, and no writes inside
#      the BuildKit state directory within
#      WATCHDOG_ACTIVITY_WINDOW_SECONDS.
#   3. The restart cooldown has elapsed and the hourly
#      restart budget is not exhausted.
#
# FAIL-SAFE: if build activity cannot be determined
# (state dir unreadable, process scan fails), the
# watchdog logs DIAGNOSTIC and exits without restarting. CNI namespace
# files can outlive pool eviction and cannot establish daemon failure.
# It never touches application workload containers —
# only the buildkit daemon unit.
#
# All decisions are appended to the journal with a
# structured tag for audit.
set -u

. "${1:-/etc/cloudpilot/isolated-backend/versions.env}" || exit 1

log() { logger -t cloudpilot-buildkit-watchdog -- "$*"; }

now=$(date +%s)
state_dir="$BUILDKIT_STATE_DIR"
unit="cloudpilot-buildkit-patched.service"
rate_file="$state_dir/watchdog-restarts"

# --- 1. Health probe -------------------------------------------------
healthy=0
if [ -S "$BUILDKIT_SOCKET" ] && \
   timeout 10 buildctl --addr "unix://$BUILDKIT_SOCKET" debug workers >/dev/null 2>&1; then
    healthy=1
fi

if [ "$healthy" -eq 1 ]; then
    log "OK socket-healthy"
    exit 0
fi

log "UNHEALTHY socket=$BUILDKIT_SOCKET probe-failed"

# systemd owns startup/shutdown and automatic crash recovery. Never send a
# restart to a live daemon, even if neither the socket nor its workers can
# be observed. This also protects solves still waiting for a worker process.
failed_and_idle() {
    local state
    state=$(systemctl show "$unit" -p ActiveState -p MainPID -p ControlPID -p Job) || return 1
    grep -qx 'ActiveState=failed' <<< "$state" &&
        grep -qx 'MainPID=0' <<< "$state" &&
        grep -qx 'ControlPID=0' <<< "$state" &&
        grep -qx 'Job=' <<< "$state"
}

if ! failed_and_idle; then
    log "SKIP daemon-active-transitioning-or-unconfirmed; refusing restart"
    exit 0
fi

# --- 2. Build-activity guard (fail closed) ----------------------------
# Any uncertainty here means DO NOT restart.

# Processes anchored to the BuildKit state root are build
# workers (runc/runsc children, buildkitd helpers). The owning daemon's
# exit has already been confirmed. Application workloads live under the
# Docker/containerd state root and never match this path.
# state_dir is a fixed safe path (no regex metacharacters).
if pgrep -f -- "$state_dir" >/dev/null 2>&1; then
    log "SKIP active-build-processes present"
    exit 0
elif [ "$?" -ne 1 ]; then
    log "DIAGNOSTIC process-scan-failed — refusing restart"
    exit 0
fi

# State-dir write activity: an active build touches its
# snapshot/cache files continuously.
if [ ! -d "$state_dir" ]; then
    log "DIAGNOSTIC state-dir-missing $state_dir — refusing restart"
    exit 0
fi
if ! recent=$(find "$state_dir" -type f ! -path "$rate_file" -newermt "@$((now - WATCHDOG_ACTIVITY_WINDOW_SECONDS))" -print -quit 2>/dev/null); then
    log "DIAGNOSTIC state-dir-unreadable — refusing restart"
    exit 0
fi
if [ -n "$recent" ]; then
    log "SKIP recent-state-activity $recent"
    exit 0
fi

# --- 3. Cooldown + rate limit ----------------------------------------
last_restart=0
count_hour=0
if [ -f "$rate_file" ]; then
    # File format: "<epoch> <count>"
    if ! read -r last_restart count_hour extra < "$rate_file" ||
        [[ ! $last_restart =~ ^(0|[1-9][0-9]{0,9})$ || ! $count_hour =~ ^(0|[1-9][0-9]{0,9})$ || -n $extra ]]; then
        log "DIAGNOSTIC invalid-restart-history — refusing restart"
        exit 0
    fi
fi

if [ $((now - last_restart)) -lt "$WATCHDOG_RESTART_COOLDOWN_SECONDS" ]; then
    log "SKIP cooldown remaining=$((WATCHDOG_RESTART_COOLDOWN_SECONDS - (now - last_restart)))s"
    exit 0
fi

# Decay the hourly counter.
if [ $((now - last_restart)) -ge 3600 ]; then
    count_hour=0
fi
if [ "$count_hour" -ge "$WATCHDOG_MAX_RESTARTS_PER_HOUR" ]; then
    log "SKIP rate-limited restarts-last-hour=$count_hour"
    exit 0
fi

# Recheck after the activity scan. Starting an already running unit is a
# no-op and fail mode will not replace a conflicting systemd job.
failed_and_idle || exit 0
echo "$now $((count_hour + 1))" > "$rate_file" || exit 1
log "START unit=$unit reason=failed-and-idle count=$((count_hour + 1))"
if ! systemctl --job-mode=fail start "$unit"; then
    log "ERROR start-failed unit=$unit"
    exit 1
fi
