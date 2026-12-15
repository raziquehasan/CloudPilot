#!/bin/bash
# CloudPilot isolated backend — LIVE CONFIGURATION COLLECTOR.
#
# READ-ONLY diagnostic bundle for the infrastructure owner.
# Run on the isolated backend (ip-172-31-14-213) as a user
# with sudo. Collects the exact production configuration of
# the BuildKit/gVisor/CNI stack so it can be compared with
# the version-controlled templates in this directory BEFORE
# any provisioning change is applied.
#
# Collects NO credentials, private keys, environment
# secrets or tokens. File contents under /etc and /opt are
# included in full (they contain no secrets by policy); any
# *.env files are reduced to variable NAMES only.
#
# Usage:
#   sudo bash collect-live-config.sh [output-dir]
#
# Output: <output-dir>/live-config-<timestamp>.tar.gz plus a
# SHA256 manifest. Review before sharing.
set -euo pipefail

OUT="${1:-/tmp/cloudpilot-live-config-$(date +%Y%m%d%H%M%S)}"
install -d -m 0700 "$OUT"

collect() { # label, command...
    local label="$1"; shift
    echo "== $label" >> "$OUT/INDEX.txt"
    "$@" >> "$OUT/INDEX.txt" 2>&1 || echo "(unavailable)" >> "$OUT/INDEX.txt"
}

# --- Versions -------------------------------------------------------------
{
    echo "== versions"
    /usr/libexec/cloudpilot/buildkit/buildkitd --version 2>&1 || true
    /usr/local/bin/runsc --version 2>&1 | head -3 || true
    /usr/local/bin/buildctl --version 2>&1 || true
    dpkg -l 2>/dev/null | grep -iE 'buildkit|gvisor|runsc|containerd|docker.io|cni' || true
    ls -la /opt/cni/bin 2>/dev/null || true
} > "$OUT/versions.txt"

# --- runsc wrapper ---------------------------------------------------------
for f in \
    /opt/cloudpilot-secure-builder/patched-runtime-20261207/runsc-buildkit-wrapper.sh \
    /opt/cloudpilot-secure-builder/runsc-buildkit-wrapper.sh \
    /usr/local/bin/runsc-buildkit-wrapper.sh; do
    [ -f "$f" ] && { echo "== $f"; ls -l "$f"; sha256sum "$f"; cat "$f"; } \
        >> "$OUT/runsc-wrapper.txt"
done
[ -f "$OUT/runsc-wrapper.txt" ] || echo "wrapper not found at expected paths" > "$OUT/runsc-wrapper.txt"
# Also locate any runsc wrapper on disk.
find /opt /usr/local /etc -name '*runsc*wrapper*' -o -name '*buildkit*wrapper*' 2>/dev/null \
    | while read -r p; do echo "$p"; done > "$OUT/wrapper-candidates.txt" || true

# --- BuildKit configuration -------------------------------------------------
{
    echo "== buildkitd.toml candidates"
    for f in /etc/cloudpilot/buildkitd.toml /etc/buildkit/buildkitd.toml \
             /etc/buildkitd.toml /opt/cloudpilot-secure-builder/buildkitd.toml; do
        [ -f "$f" ] && { echo "--- $f"; ls -l "$f"; sha256sum "$f"; cat "$f"; }
    done
    echo "== effective buildkitd cmdline"
    systemctl cat cloudpilot-buildkit-patched.service 2>/dev/null || true
    pgrep -af buildkitd || true
} > "$OUT/buildkit-config.txt"

# --- Systemd units -----------------------------------------------------------
{
    for u in cloudpilot-buildkit-patched.service cloudpilot-buildkit-health.service \
             cloudpilot-buildkit-health.timer \
             cloudpilot-execution-backend-sealed.service \
             cloudpilot-execution-backend.service docker.service containerd.service; do
        echo "===== $u ====="
        systemctl cat "$u" 2>&1 || true
        echo "--- status ---"
        systemctl is-enabled "$u" 2>&1 || true
        systemctl is-active "$u" 2>&1 || true
    done
    echo "===== drop-in directories ====="
    find /etc/systemd/system -name '*.d' -type d 2>/dev/null | while read -r d; do
        echo "--- $d"; ls -la "$d"
    done
} > "$OUT/systemd-units.txt"

# --- Socket guard --------------------------------------------------------------
{
    for f in /usr/local/bin/cloudpilot-ensure-buildkit-socket.sh \
             /usr/local/bin/*socket*guard* /etc/cloudpilot/*socket*; do
        [ -f "$f" ] && { echo "--- $f"; ls -l "$f"; sha256sum "$f"; cat "$f"; }
    done
    echo "== socket dir state"
    ls -la /run/cloudpilot-buildkit-patched/ 2>&1 || true
} > "$OUT/socket-guard.txt"

# --- CNI ------------------------------------------------------------------------
{
    echo "== cni config dirs"
    ls -la /etc/cni/net.d/ /etc/cloudpilot/cni/ 2>/dev/null || true
    for f in /etc/cni/net.d/* /etc/cloudpilot/cni/*; do
        [ -f "$f" ] && { echo "--- $f"; cat "$f"; }
    done
    echo "== cni binaries"
    ls -la /opt/cni/bin/ 2>/dev/null || true
} > "$OUT/cni.txt"

# --- Watchdog ---------------------------------------------------------------------
{
    for f in /usr/local/bin/cloudpilot-buildkit-health.sh \
             /usr/local/bin/*watchdog* /opt/*watchdog*; do
        [ -f "$f" ] && { echo "--- $f"; ls -l "$f"; sha256sum "$f"; cat "$f"; }
    done
    echo "== watchdog timers"
    systemctl list-timers --all 2>/dev/null | grep -i cloudpilot || true
} > "$OUT/watchdog.txt"

# --- Permissions / checksums of the whole stack --------------------------------------
{
    echo "== checksums"
    sha256sum \
        /opt/cloudpilot-secure-builder/*wrapper* \
        /etc/cloudpilot/buildkitd.toml \
        /usr/local/bin/cloudpilot-buildkit-health.sh \
        /usr/local/bin/cloudpilot-ensure-buildkit-socket.sh \
        /etc/systemd/system/cloudpilot-buildkit* \
        2>/dev/null || true
    echo "== ownership"
    ls -la /opt/cloudpilot-secure-builder/ /etc/cloudpilot/ \
           /usr/libexec/cloudpilot/buildkit/ /var/lib/cloudpilot-buildkit/ 2>/dev/null || true
} > "$OUT/permissions.txt"

# --- Env var NAMES only (no values) ---------------------------------------------------
for f in /etc/cloudpilot/*.env /etc/cloudpilot/**/*.env; do
    [ -f "$f" ] && { echo "== $f (names only)"; sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' "$f"; } 
done > "$OUT/env-names.txt" 2>/dev/null || true

# --- Mandatory redaction pass ---------------------------------------------------------
# Every collected file is filtered for credential-shaped
# content. The bundle is STILL not automatically safe to
# share: review REDACTION-NOTICE.txt and skim the output
# before transmitting it anywhere.
REDACT="$(cd "$(dirname "$0")" && pwd)/bin/redact-stream.sh"
for f in "$OUT"/*.txt; do
    [ -f "$f" ] || continue
    "$REDACT" < "$f" > "$f.redacted" && mv "$f.redacted" "$f"
done

cat > "$OUT/REDACTION-NOTICE.txt" <<'NOTICE'
REVIEW REQUIRED BEFORE SHARING
================================
This bundle passed through bin/redact-stream.sh, which masks
private-key blocks, AWS access keys, URI passwords and
credential-looking assignments. Redaction is best-effort:

1. Skim every file for residual secrets, internal hostnames
   you do not want disclosed, or tenant-identifying data.
2. env-names.txt contains variable NAMES only — verify no
   values leaked.
3. systemd-units.txt may include Environment= lines from
   drop-ins; confirm no secrets remain after redaction.
4. Do NOT attach this bundle to public issues, PRs or chats.
   Share it only through the approved private channel.
NOTICE

tar -czf "$OUT.tar.gz" -C "$(dirname "$OUT")" "$(basename "$OUT")"
sha256sum "$OUT.tar.gz" > "$OUT.tar.gz.sha256"
echo "Bundle: $OUT.tar.gz"
echo "SHA256: $(cut -d' ' -f1 "$OUT.tar.gz.sha256")"
echo "WARNING: review $OUT/REDACTION-NOTICE.txt before sharing the bundle."
