#!/usr/bin/env bash
# Disposable acceptance — EXEC host bootstrap.
# Docker engine + gVisor/runsc for the isolated runtime backend.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

apt-get update -y
apt-get install -y --no-install-recommends \
  docker.io docker-compose-v2 \
  ca-certificates curl jq unzip iptables gnupg \
  awscli

systemctl enable --now docker
usermod -aG docker ubuntu || true

# --- gVisor / runsc (official APT repo) ---
arch="$(dpkg --print-architecture)"
curl -fsSL https://gvisor.dev/archive.key \
  | gpg --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg
echo "deb [arch=${arch} signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" \
  > /etc/apt/sources.list.d/gvisor.list
apt-get update -y
apt-get install -y runsc

# Register runsc as a Docker runtime.
mkdir -p /etc/docker
cat > /etc/docker/daemon.json <<'JSON'
{
  "runtimes": {
    "runsc": { "path": "/usr/bin/runsc" }
  }
}
JSON
systemctl restart docker

# --- verification evidence ---
{
  echo "=== runsc ==="
  runsc --version || true
  echo "=== docker info runtimes ==="
  docker info --format '{{json .Runtimes}}' || true
  echo "=== docker version ==="
  docker --version
  echo "=== imdsv2 hop limit check ==="
  TOKEN=$(curl -s -X PUT "http://169.254.169.254/latest/api/token" -H "X-aws-ec2-metadata-token-ttl-seconds: 60" || true)
  curl -s -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/ || true
  echo "=== bootstrap complete $(date -u +%FT%TZ) ==="
} | tee /var/log/acceptance-bootstrap.log
