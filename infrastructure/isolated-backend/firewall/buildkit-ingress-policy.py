#!/usr/bin/env python3
"""Install and verify the reviewed BuildKit ingress table."""

import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys


NFT = "/usr/sbin/nft"
TABLE = "cloudpilot_buildkit_ingress"
BRIDGE = "br-cp-bk-patch"
POLICY_SHA256 = "cfd570ed0e56b5be2343955599ba4bdc4310bd199ea5a8c68f18c9639df9441f"


def match(source, key, operation, value):
    return {"match": {"left": {source: {"key": key}}, "op": operation, "right": value}}


def approved_table():
    table = {"family": "inet", "table": TABLE}
    rule = {**table, "chain": "forward"}
    ingress = [
        match("meta", "oifname", "==", BRIDGE),
        match("meta", "iifname", "!=", BRIDGE),
    ]
    replies = [
        *ingress,
        {"match": {
            "left": {"ct": {"key": "state"}},
            "op": "in",
            "right": {"set": ["established", "related"]},
        }},
        match("ct", "direction", "==", "reply"),
        {"return": None},
    ]
    drop = [*ingress, {"counter": None}, {"drop": None}]
    return [
        {"table": {"family": "inet", "name": TABLE}},
        {"chain": {
            **table, "name": "forward", "type": "filter", "hook": "forward",
            "prio": -20, "policy": "accept",
        }},
        {"rule": {**rule, "expr": replies}},
        {"rule": {**rule, "expr": drop}},
    ]


def verify_live():
    result = subprocess.run(
        [NFT, "-j", "-s", "list", "table", "inet", TABLE],
        capture_output=True, check=True, timeout=10,
    )
    live = json.loads(result.stdout)["nftables"]
    # Stateless output omits counter values. Omit only object handles and
    # nft's version banner; preserve chain properties and exact rule order.
    normalized = [
        {kind: {key: value for key, value in item.items() if key != "handle"}
         for kind, item in entry.items()}
        for entry in live if set(entry) != {"metainfo"}
    ]
    # Counter packet/byte values change at runtime and their JSON shape
    # varies across nftables versions under --stateless. Require the
    # counter expression to be present but ignore its counters.
    for entry in normalized:
        rule = entry.get("rule")
        if isinstance(rule, dict):
            for expr in rule.get("expr", []):
                if isinstance(expr, dict) and "counter" in expr:
                    expr["counter"] = None
    if normalized != approved_table():
        raise ValueError("loaded inet table differs from the approved ingress policy")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("apply", "check"))
    parser.add_argument("--policy", type=Path, default=Path("/etc/cloudpilot/buildkit-ingress.nft"))
    args = parser.parse_args()
    try:
        policy = args.policy.read_bytes()
        if hashlib.sha256(policy).hexdigest() != POLICY_SHA256:
            raise ValueError("policy file checksum differs from the approved ingress policy")
        if args.action == "apply":
            # Submit the same bytes that were verified. nft applies the table
            # replacement as one transaction, preserving it on batch failure.
            subprocess.run([NFT, "-f", "-"], input=policy, check=True, timeout=10)
        verify_live()
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError) as error:
        print(f"BuildKit ingress verification failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
