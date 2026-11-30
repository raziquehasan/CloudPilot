#!/usr/bin/env bash
set -euo pipefail

[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }
api_uid="$(id -u cloudpilot-api)"
[[ $api_uid =~ ^[1-9][0-9]*$ ]] || { echo 'Invalid API UID.' >&2; exit 1; }

# Replace only our table in one atomic transaction. Add is idempotent and
# ensures the delete succeeds on first boot. Docker tables remain untouched.
/usr/sbin/nft -f - <<RULES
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
    ip daddr 169.254.169.254 meta skuid $api_uid counter accept
    ip daddr 169.254.169.254 counter drop
    ip6 daddr fd00:ec2::254 counter drop
  }
}
RULES
