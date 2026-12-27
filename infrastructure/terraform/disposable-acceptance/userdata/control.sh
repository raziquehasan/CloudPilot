#!/usr/bin/env bash
# Disposable acceptance — CONTROL host bootstrap.
# Mirrors production control-plane dependencies: Docker engine,
# build essentials. Application stack deploy is a separate,
# reviewed step (signed release inputs).
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

apt-get update -y
apt-get install -y --no-install-recommends \
  docker.io docker-compose-v2 \
  ca-certificates curl jq unzip \
  postgresql-client redis-tools \
  awscli

systemctl enable --now docker
usermod -aG docker ubuntu || true

echo "control bootstrap complete: $(docker --version)"
