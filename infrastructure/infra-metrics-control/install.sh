#!/usr/bin/env bash
# Install or verify the CloudPilot control-plane infrastructure metrics
# collector (PostgreSQL + Redis on loopback 9471/9472). Idempotent; safe to
# re-run. Never touches the Docker tunnel listener on 127.0.0.1:9470.
set -euo pipefail

SERVICE=cloudpilot-infra-metrics-control
ACCOUNT=cloudpilot-infra-metrics
CONFIG_DIR=/etc/cloudpilot/infra-metrics-control
OPT_DIR=/opt/cloudpilot/infra-metrics-control
UNIT=cloudpilot-infra-metrics-control.service
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
    cat >&2 <<'EOF'
Usage: install.sh --bundle <server.bundle.mjs> --bundle-sha256 <hex> [--config <config.json>]
       install.sh --verify-only
EOF
    exit 64
}

BUNDLE="" CONFIG="" EXPECTED_SHA="" VERIFY_ONLY=0
while (($#)); do
    case "$1" in
        --bundle) BUNDLE="${2:?}"; shift 2 ;;
        --config) CONFIG="${2:?}"; shift 2 ;;
        --bundle-sha256) EXPECTED_SHA="${2:?}"; shift 2 ;;
        --verify-only) VERIFY_ONLY=1; shift ;;
        *) usage ;;
    esac
done

fail() { echo "NO-GO [infra-metrics-control] $*" >&2; exit 1; }

verify_installation() {
    [[ "$(id -u "$ACCOUNT" 2>/dev/null || true)" =~ ^[0-9]+$ ]] || fail "service account missing"
    id -nG "$ACCOUNT" | tr ' ' '\n' | grep -qx docker && fail "service account must not be in the docker group"
    [[ -d "$CONFIG_DIR" && ! -L "$CONFIG_DIR" ]] || fail "config directory missing or unsafe"
    [[ "$(stat -c '%U:%G %a' "$CONFIG_DIR")" == "root:$ACCOUNT 750" ]] || fail "config directory ownership/mode wrong"
    for file in config.json scrape.token; do
        [[ -f "$CONFIG_DIR/$file" && ! -L "$CONFIG_DIR/$file" ]] || fail "$file missing or unsafe"
        [[ "$(stat -c '%U:%G %a' "$CONFIG_DIR/$file")" == "root:$ACCOUNT 640" ]] || fail "$file ownership/mode wrong"
    done
    [[ -f "/etc/systemd/system/$UNIT" ]] || fail "systemd unit missing"
    systemctl is-active --quiet "$SERVICE" || fail "service not active"
    systemctl is-enabled --quiet "$SERVICE" || fail "service not enabled"
    # Every bound metrics port must be loopback-only; configured backends must
    # listen and require the bearer credential. Port 9470 belongs to the
    # Docker tunnel and is checked for loopback binding only.
    for port in 9470 9471 9472; do
        mapfile -t addrs < <(ss -H -ltn "sport = :$port" | awk '{print $4}')
        for addr in "${addrs[@]}"; do
            [[ "$addr" == "127.0.0.1:$port" ]] || fail "non-loopback listener on :$port ($addr)"
        done
    done
    for backend in postgres redis; do
        if [[ $backend == postgres ]]; then port=9471; else port=9472; fi
        if grep -q "\"$backend\"" "$CONFIG_DIR/config.json"; then
            ss -H -ltn "sport = :$port" | grep -q . || fail "configured $backend has no listener on :$port"
            code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 4 "http://127.0.0.1:$port/metrics" || true)
            [[ "$code" == "401" ]] || fail "unauthenticated scrape on $port returned $code"
        elif ss -H -ltn "sport = :$port" | grep -q .; then
            fail "listener on :$port but $backend is not configured"
        fi
    done
    echo "PASS: $SERVICE verified (loopback listeners, bearer required)"
}

if ((VERIFY_ONLY)); then
    [[ $EUID -eq 0 ]] || fail "must run as root"
    verify_installation
    exit 0
fi

[[ $EUID -eq 0 ]] || fail "must run as root"
[[ -n "$BUNDLE" && -f "$BUNDLE" && ! -L "$BUNDLE" ]] || fail "bundle missing or unsafe"
[[ "$(stat -c '%s' "$BUNDLE")" -gt 1024 ]] || fail "bundle implausibly small"
[[ "$EXPECTED_SHA" =~ ^[a-f0-9]{64}$ ]] || fail "--bundle-sha256 is required"
[[ "$(sha256sum "$BUNDLE" | awk '{print $1}')" == "$EXPECTED_SHA" ]] || fail "bundle digest mismatch"
[[ -z "$CONFIG" || ( -f "$CONFIG" && ! -L "$CONFIG" ) ]] || fail "config source missing or unsafe"

if ! id -u "$ACCOUNT" >/dev/null 2>&1; then
    useradd -r -s /usr/sbin/nologin -d /var/lib/"$ACCOUNT" "$ACCOUNT"
fi
id -nG "$ACCOUNT" | tr ' ' '\n' | grep -qx docker && fail "refusing docker group membership for $ACCOUNT"

install -d -m 0750 -o root -g "$ACCOUNT" "$CONFIG_DIR" "$OPT_DIR"
install -m 0755 -o root -g root "$BUNDLE" "$OPT_DIR/server.bundle.mjs"

if [[ -n "$CONFIG" ]]; then
    install -m 0640 -o root -g "$ACCOUNT" "$CONFIG" "$CONFIG_DIR/config.json.new"
    mv "$CONFIG_DIR/config.json.new" "$CONFIG_DIR/config.json"
elif [[ ! -f "$CONFIG_DIR/config.json" ]]; then
    install -m 0640 -o root -g "$ACCOUNT" "$HERE/config.example.json" "$CONFIG_DIR/config.json"
    echo "NOTE: replace placeholder credentials in $CONFIG_DIR/config.json before first start" >&2
fi
[[ -f "$CONFIG_DIR/config.json" && ! -L "$CONFIG_DIR/config.json" ]] || fail "config.json missing"

if [[ ! -f "$CONFIG_DIR/scrape.token" ]]; then
    openssl rand -hex 32 > "$CONFIG_DIR/scrape.token.new"
    chown root:"$ACCOUNT" "$CONFIG_DIR/scrape.token.new"
    chmod 0640 "$CONFIG_DIR/scrape.token.new"
    mv "$CONFIG_DIR/scrape.token.new" "$CONFIG_DIR/scrape.token"
fi
[[ "$(stat -c '%s' "$CONFIG_DIR/scrape.token")" -ge 43 ]] || fail "scrape.token malformed"

install -m 0644 -o root -g root "$HERE/$UNIT" "/etc/systemd/system/$UNIT"
systemctl daemon-reload
systemctl enable "$SERVICE"
# Always restart: a reinstall must load the newly staged bundle even when the
# service is already running; on first install restart behaves as start.
systemctl restart "$SERVICE"

# Bounded readiness wait before verification.
for _ in $(seq 1 30); do
    systemctl is-active --quiet "$SERVICE" && break
    sleep 1
done
verify_installation
