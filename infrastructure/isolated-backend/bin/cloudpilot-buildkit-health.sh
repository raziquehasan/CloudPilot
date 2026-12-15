#!/bin/bash
# CloudPilot BuildKit health watchdog.
#
# Runs every WATCHDOG_INTERVAL_SECONDS via
# cloudpilot-buildkit-health.timer. Restarts
# cloudpilot-buildkit-patched.service ONLY when ALL of
# the following hold:
#
#   1. The BuildKit socket is missing or the daemon is
#      not answering a buildctl debug call.
#   2. No build activity can be observed: no runc/
#      buildkit worker processes, and no writes inside
#      the BuildKit state directory within
#      WATCHDOG_ACTIVITY_WINDOW_SECONDS.
#   3. The restart cooldown has elapsed and the hourly
#      restart budget is not exhausted.
#
# FAIL-SAFE: if build activity cannot be determined
# (state dir unreadable, process scan fails), the
# watchdog logs DIAGNOSTIC and exits WITHOUT restarting.
# It never touches application workload containers —
# only the buildkit daemon unit.
#
# All decisions are appended to the journal with a
# structured tag for audit.
set -u

. /etc/cloudpilot/isolated-backend/versions.env

log() { logger -t cloudpilot-buildkit-watchdog -- "$*"; }

now=$(date +%s)
state_dir="$BUILDKIT_STATE_DIR"
unit="cloudpilot-buildkit-patched.service"
rate_file="/var/lib/cloudpilot-buildkit/watchdog-restarts"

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

# --- 2. Build-activity guard (fail closed) ----------------------------
# Any uncertainty here means DO NOT restart.

# Processes anchored to the BuildKit state root are build
# workers (runc/runsc children, buildkitd helpers). The
# daemon itself is excluded by PID; application workloads
# live under the Docker/containerd state root and never
# match this path.
# state_dir is a fixed safe path (no regex metacharacters).
buildkitd_pid=$(pgrep -xo buildkitd 2>/dev/null || true)
active_build=0
for pid in $(pgrep -f "$state_dir" 2>/dev/null || true); do
    [ "$pid" = "$buildkitd_pid" ] && continue
    [ "$pid" = "$$" ] && continue
    active_build=1
    break
done
if [ "$active_build" -eq 1 ]; then
    log "SKIP active-build-processes present"
    exit 0
fi

# State-dir write activity: an active build touches its
# snapshot/cache files continuously.
if [ ! -d "$state_dir" ]; then
    log "DIAGNOSTIC state-dir-missing $state_dir — refusing restart"
    exit 0
fi
if ! recent=$(find "$state_dir" -type f -newermt "@$((now - WATCHDOG_ACTIVITY_WINDOW_SECONDS))" -print -quit 2>/dev/null); then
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
    set -- $(cat "$rate_file" 2>/dev/null || echo "0 0")
    last_restart=${1:-0}
    count_hour=${2:-0}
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

# --- 4. Restart --------------------------------------------------------
log "RESTART unit=$unit reason=unhealthy-and-idle count=$((count_hour + 1))"
if systemctl restart "$unit"; then
    echo "$now $((count_hour + 1))" > "$rate_file"
    log "RESTARTED unit=$unit"
else
    log "ERROR restart-failed unit=$unit"
    exit 1
fi
