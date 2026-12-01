#!/usr/bin/env bash
set -euo pipefail

render_metadata_rules() {
  local api_uid=$1
  [[ $api_uid =~ ^[1-9][0-9]*$ ]] || { echo 'Invalid API UID.' >&2; return 1; }
  cat <<RULES
add table inet cloudpilot_metadata
delete table inet cloudpilot_metadata
table inet cloudpilot_metadata {
  chain forward_imds {
    type filter hook forward priority -300; policy accept;
    ip daddr 169.254.169.254 counter drop
    ip6 daddr fd00:ec2::254 counter drop
  }
  chain output_imds {
    type filter hook output priority -10; policy accept;
    ip daddr 169.254.169.254 meta skuid 0 counter accept
    ip daddr 169.254.169.254 meta skuid $api_uid counter accept
    ip daddr 169.254.169.254 counter drop
    ip6 daddr fd00:ec2::254 counter drop
  }
}
RULES
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  [[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }
  api_uid="$(id -u cloudpilot-api)"

  # Validate the complete batch before submitting a single atomic transaction.
  # Add ensures delete succeeds even on first boot. Docker tables are untouched.
  rules="$(render_metadata_rules "$api_uid")"
  /usr/sbin/nft -f - <<<"$rules"
fi
