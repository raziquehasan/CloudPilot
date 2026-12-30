#!/bin/bash
# CloudPilot isolated backend — read-only infrastructure
# verification. Exits non-zero on the first failed check.
set -u

HERE=$(cd "$(dirname "$0")" && pwd)
. /etc/cloudpilot/isolated-backend/versions.env 2>/dev/null || . "$HERE/versions.env"

fail() { echo "[verify] FAIL: $*" >&2; exit 1; }
ok() { echo "[verify] ok: $*"; }

# Pinned binaries present and correct versions.
[ -x "$BUILDKIT_BINARY" ] || fail "buildkitd missing at $BUILDKIT_BINARY"
"$BUILDKIT_BINARY" --version | grep -q "$BUILDKIT_VERSION" \
    || fail "buildkitd version mismatch"
ok "buildkitd $BUILDKIT_VERSION"

[ -x "$RUNSC_BINARY" ] || fail "runsc missing at $RUNSC_BINARY"
"$RUNSC_BINARY" --version | grep -q "$RUNSC_VERSION" \
    || fail "runsc version mismatch"
ok "runsc $RUNSC_VERSION"

for bin in bridge host-local; do
    [ -x "$CNI_BIN_DIR/$bin" ] || fail "CNI plugin missing: $bin"
done
ok "cni plugins $CNI_PLUGINS_VERSION"

# Wrapper disables the rootfs overlay.
grep -q -- '--overlay2=none' "$RUNSC_BUILDKIT_WRAPPER" \
    || fail "runsc wrapper missing --overlay2=none"
ok "runsc buildkit wrapper"

# Daemon config points at the wrapper, CNI pool of one.
grep -q 'binary = "/opt/cloudpilot-secure-builder/runsc-buildkit-wrapper.sh"' "$BUILDKIT_CONFIG" \
    || fail "buildkitd.toml missing runsc wrapper binary"
grep -q 'cniPoolSize = 1' "$BUILDKIT_CONFIG" \
    || fail "buildkitd.toml missing cniPoolSize = 1"
grep -q 'cniConfigPath = "/etc/cloudpilot/cni"' "$BUILDKIT_CONFIG" \
    || fail "buildkitd.toml missing cniConfigPath"
ok "buildkitd.toml"

# Units installed and enabled.
for unit in cloudpilot-buildkit-patched.service cloudpilot-buildkit-health.timer; do
    [ -f "/etc/systemd/system/$unit" ] || fail "unit missing: $unit"
    systemctl is-enabled --quiet "$unit" || fail "unit not enabled: $unit"
done
ok "systemd units enabled"

# Socket-readiness drop-in present.
[ -f /etc/systemd/system/cloudpilot-execution-backend-sealed.service.d/10-socket-readiness.conf ] \
    || fail "socket-readiness drop-in missing"
ok "socket-readiness drop-in"

cmp -s "$HERE/bin/cloudpilot-docker-generation.py" /usr/local/bin/cloudpilot-docker-generation.py \
    || fail "Docker generation recorder mismatch"
cmp -s "$HERE/systemd/docker.service.d/20-cloudpilot-generation.conf" /etc/systemd/system/docker.service.d/20-cloudpilot-generation.conf \
    || fail "Docker generation unit mismatch"
ok "Docker generation hooks"


# Watchdog safety invariants (static checks).
wd=/usr/local/bin/cloudpilot-buildkit-health.sh
[ -x "$wd" ] || fail "watchdog missing"
grep -q 'WATCHDOG_MAX_RESTARTS_PER_HOUR' "$wd" || fail "watchdog missing rate limit"
grep -q 'refusing restart' "$wd" || fail "watchdog missing fail-safe"
grep -q 'SKIP active-build-processes' "$wd" || fail "watchdog missing build guard"
grep -q 'SKIP cooldown' "$wd" || fail "watchdog missing cooldown"
grep -q 'systemctl --job-mode=fail start' "$wd" || fail "watchdog missing non-interrupting start"
if grep -Eq 'systemctl[[:space:]]+restart' "$wd"; then fail "watchdog can restart a live daemon"; fi
ok "watchdog safety controls"

# Socket directory guard present.
[ -x /usr/local/bin/cloudpilot-ensure-buildkit-socket.sh ] \
    || fail "socket guard missing"
ok "socket guard"

# Daemon health (soft check — reported, not fatal if the
# host is mid-restart).
if [ -S "$BUILDKIT_SOCKET" ]; then
    ok "buildkit socket present"
else
    echo "[verify] WARN: buildkit socket not present yet" >&2
fi

echo "[verify] all checks passed"
