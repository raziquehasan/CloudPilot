#!/usr/bin/env bash
set -euo pipefail

dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$dir/apply-metadata-firewall.sh"

# Check the complete transaction, including priorities, allow-rule order,
# both forwarding drops, and the absence of any other metadata exceptions.
diff -u - <(render_metadata_rules 987) <<'EXPECTED'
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
    ip daddr 169.254.169.254 meta skuid 987 counter accept
    ip daddr 169.254.169.254 counter drop
    ip6 daddr fd00:ec2::254 counter drop
  }
}
EXPECTED

for invalid in '' 0 -1 '987 counter accept'; do
  if render_metadata_rules "$invalid" >/dev/null 2>&1; then
    echo "Accepted an invalid API UID: $invalid" >&2
    exit 1
  fi
done

script="$dir/apply-metadata-firewall.sh"
[[ $(grep -cF '/usr/sbin/nft ' "$script") == 1 ]]
grep -qxF '  /usr/sbin/nft -f - <<<"$rules"' "$script"

unit="$(tr -d '\r' < "$dir/cloudpilot-metadata-early.service")"
directives=(
  'DefaultDependencies=no'
  'After=local-fs.target nftables.service'
  'Before=docker.service docker.socket shutdown.target'
  'Type=oneshot'
  'ExecStart=/usr/local/sbin/cloudpilot-apply-metadata-firewall'
  'ExecReload=/usr/local/sbin/cloudpilot-apply-metadata-firewall'
  'RemainAfterExit=yes'
  'RequiredBy=docker.service docker.socket'
)
for directive in "${directives[@]}"; do
  grep -qxF "$directive" <<<"$unit"
done
echo 'Metadata rule and Docker boot ordering checks passed.'
