#!/bin/bash
# CloudPilot isolated backend — infrastructure installer.
#
# Idempotently provisions the pinned BuildKit + gVisor +
# CNI stack, systemd units and watchdog on the isolated
# execution host. Safe to re-run: every step verifies
# before changing state.
#
# Usage (on the isolated backend, as root):
#   ./install.sh [--verify-only]
#
# This script NEVER touches application workloads, the
# execution backend container's own configuration beyond
# the documented socket-readiness drop-in, security
# groups, SSH or IAM. It does not restart the sealed
# backend service; run `systemctl restart
# cloudpilot-execution-backend-sealed.service` only under
# the release procedure.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=versions.env
. "$HERE/versions.env"

VERIFY_ONLY=0
[ "${1:-}" = "--verify-only" ] && VERIFY_ONLY=1

log() { echo "[install] $*"; }
fail() { echo "[install] FAIL: $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "must run as root"
[ -d /etc/cloudpilot ] || install -d -m 0755 /etc/cloudpilot
install -d -m 0755 /etc/cloudpilot/isolated-backend
install -d -m 0755 "$BUILDKIT_STATE_DIR"
install -d -m 0755 /opt/cloudpilot-secure-builder /usr/local/bin
install -d -m 0755 /usr/libexec/cloudpilot/buildkit
install -d -m 0755 /etc/cloudpilot/cni "$CNI_BIN_DIR"

if [ "$VERIFY_ONLY" -eq 1 ]; then
    log "verify-only mode: checking installed state"
    "$HERE/verify.sh"
    exit $?
fi

# --- 1. Pinned BuildKit ------------------------------------------------
if [ ! -x "$BUILDKIT_BINARY" ] || \
   ! "$BUILDKIT_BINARY" --version 2>/dev/null | grep -q "$BUILDKIT_VERSION"; then
    log "installing buildkit $BUILDKIT_VERSION"
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    arch=$(dpkg --print-architecture)
    curl -fsSL --retry 3 -o "$tmp/buildkit.tar.gz" \
        "https://github.com/moby/buildkit/releases/download/${BUILDKIT_VERSION}/buildkit-${BUILDKIT_VERSION#v}.linux-${arch}.tar.gz"
    tar -xzf "$tmp/buildkit.tar.gz" -C "$tmp"
    install -m 0755 "$tmp/bin/buildkitd" "$BUILDKIT_BINARY"
    install -m 0755 "$tmp/bin/buildctl" /usr/local/bin/buildctl
    install -m 0644 "$tmp/examples/buildkitd.toml" /usr/share/doc/cloudpilot-buildkit-buildkitd.toml.example 2>/dev/null || true
fi
log "buildkit ok: $($BUILDKIT_BINARY --version | head -1)"

# --- 2. Pinned gVisor runsc ---------------------------------------------
if [ ! -x "$RUNSC_BINARY" ] || \
   ! "$RUNSC_BINARY" --version 2>/dev/null | grep -q "$RUNSC_VERSION"; then
    log "installing runsc $RUNSC_VERSION"
    arch=$(dpkg --print-architecture)
    curl -fsSL --retry 3 -o /tmp/runsc \
        "https://storage.googleapis.com/gvisor/releases/release/${RUNSC_VERSION}/${arch}/runsc"
    install -m 0755 /tmp/runsc "$RUNSC_BINARY"
    rm -f /tmp/runsc
fi
log "runsc ok: $($RUNSC_BINARY --version | head -1)"

# --- 3. CNI plugins ------------------------------------------------------
if [ ! -x "$CNI_BIN_DIR/bridge" ] || \
   [ ! -x "$CNI_BIN_DIR/host-local" ]; then
    log "installing CNI plugins $CNI_PLUGINS_VERSION"
    arch=$(dpkg --print-architecture)
    tmp=$(mktemp -d)
    curl -fsSL --retry 3 -o "$tmp/cni.tgz" \
        "https://github.com/containernetworking/plugins/releases/download/${CNI_PLUGINS_VERSION}/cni-plugins-linux-${arch}-${CNI_PLUGINS_VERSION#v}.tgz"
    tar -xzf "$tmp/cni.tgz" -C "$tmp"
    install -m 0755 "$tmp"/bridge "$tmp"/host-local "$tmp"/firewall "$tmp"/tuning "$tmp"/portmap "$CNI_BIN_DIR/"
    rm -rf "$tmp"
fi
log "cni plugins ok"

# --- 4. Configuration files ----------------------------------------------
install -m 0755 "$HERE/runsc-buildkit-wrapper.sh" "$RUNSC_BUILDKIT_WRAPPER"
install -m 0644 "$HERE/etc/buildkitd.toml" "$BUILDKIT_CONFIG"
install -m 0644 "$HERE/cni/cloudpilot-buildkit.conflist" /etc/cloudpilot/cni/cloudpilot-buildkit.conflist
install -m 0755 "$HERE/bin/cloudpilot-ensure-buildkit-socket.sh" /usr/local/bin/cloudpilot-ensure-buildkit-socket.sh
install -m 0755 "$HERE/bin/cloudpilot-buildkit-health.sh" /usr/local/bin/cloudpilot-buildkit-health.sh
install -m 0644 "$HERE/versions.env" /etc/cloudpilot/isolated-backend/versions.env

# --- 5. Systemd units -----------------------------------------------------
install -m 0644 "$HERE/systemd/cloudpilot-buildkit-patched.service" \
    /etc/systemd/system/cloudpilot-buildkit-patched.service
install -m 0644 "$HERE/systemd/cloudpilot-buildkit-health.service" \
    /etc/systemd/system/cloudpilot-buildkit-health.service
install -m 0644 "$HERE/systemd/cloudpilot-buildkit-health.timer" \
    /etc/systemd/system/cloudpilot-buildkit-health.timer
install -d -m 0755 /etc/systemd/system/cloudpilot-execution-backend-sealed.service.d
install -m 0644 "$HERE/systemd/cloudpilot-execution-backend-sealed.service.d/10-socket-readiness.conf" \
    /etc/systemd/system/cloudpilot-execution-backend-sealed.service.d/10-socket-readiness.conf

# The existing backend state bind mount supplies this root-written observation.
install -m 0755 "$HERE/bin/cloudpilot-docker-generation.py" /usr/local/bin/cloudpilot-docker-generation.py
install -d -m 0755 /etc/systemd/system/docker.service.d
install -m 0644 "$HERE/systemd/docker.service.d/20-cloudpilot-generation.conf" \
    /etc/systemd/system/docker.service.d/20-cloudpilot-generation.conf
systemctl daemon-reload
# Establish the current live invocation without restarting Docker.
if systemctl is-active --quiet docker.service; then
    INVOCATION_ID=$(systemctl show docker.service --property=InvocationID --value) \
        /usr/local/bin/cloudpilot-docker-generation.py start
fi
systemctl enable cloudpilot-buildkit-patched.service cloudpilot-buildkit-health.timer

# --- 6. Start order --------------------------------------------------------
# Start the daemon if it is not already active. Do NOT
# restart a healthy daemon — that would interrupt builds.
if ! systemctl is-active --quiet cloudpilot-buildkit-patched.service; then
    log "starting cloudpilot-buildkit-patched.service"
    systemctl start cloudpilot-buildkit-patched.service
fi
systemctl start cloudpilot-buildkit-health.timer || true

# --- 7. Verify -------------------------------------------------------------
"$HERE/verify.sh"
log "done"
