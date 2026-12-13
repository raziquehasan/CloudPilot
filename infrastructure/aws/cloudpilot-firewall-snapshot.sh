#!/bin/bash
# Installed from the verified toolkit on the isolated host. Read-only SSH witness.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
[[ $EUID == 0 && $# == 1 && ( $1 == --review || $1 == --digest ) ]] || exit 1

snapshot() {
  printf '%s\n' 'cloudpilot-firewall-v1' 'nftables'
  nft --stateless list ruleset
  printf '%s\n' 'iptables-legacy'
  iptables-legacy-save | sed -E '/^#/d; s/\[[0-9]+:[0-9]+\]/[0:0]/g'
  printf '%s\n' 'ip6tables-legacy'
  ip6tables-legacy-save | sed -E '/^#/d; s/\[[0-9]+:[0-9]+\]/[0:0]/g'
  printf '%s\n' 'addresses'
  ip -brief address show
  printf '%s\n' 'ipv4-routes'
  ip -4 route show table all
  printf '%s\n' 'ipv6-routes'
  ip -6 route show table all
  printf '%s\n' 'tcp-listeners'
  ss -H -ltn | awk '{print $4}' | sort -u
}

if [[ $1 == --review ]]; then
  snapshot
else
  snapshot | sha256sum | cut -d ' ' -f 1
fi
