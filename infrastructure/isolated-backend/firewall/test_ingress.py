#!/usr/bin/env python3
"""Exercise forwarding in disposable Linux network namespaces."""

import argparse
from contextlib import ExitStack
import json
import os
from pathlib import Path
import secrets
import select
import subprocess
import sys
import tempfile


FIREWALL_DIR = Path(__file__).parent
RULES = (FIREWALL_DIR / "cloudpilot-buildkit-ingress.nft").read_text()
POLICY_FILE = FIREWALL_DIR / "cloudpilot-buildkit-ingress.nft"
POLICY_TOOL = FIREWALL_DIR / "buildkit-ingress-policy.py"
BRIDGE = "br-cp-bk-patch"
TCP_SERVER = """
import socket, socketserver, sys
class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        while data := self.request.recv(64):
            self.request.sendall(data)
class Server(socketserver.ThreadingTCPServer):
    address_family = socket.AF_INET6
with Server(("::", int(sys.argv[1])), Handler) as srv:
    print("ready", flush=True)
    srv.serve_forever()
"""
UDP_SERVER = """
import socket
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
    sock.bind(("0.0.0.0", 53))
    print("ready", flush=True)
    while True:
        data, address = sock.recvfrom(64)
        sock.sendto(data, address)
"""
TCP_CLIENT = """
import socket, sys
with socket.create_connection((sys.argv[1], int(sys.argv[2])), timeout=1) as sock:
    def exchange():
        sock.sendall(b"probe")
        assert sock.recv(64) == b"probe"
    exchange()
    if len(sys.argv) == 4:
        print("ready", flush=True)
        assert sys.stdin.readline().strip() == "continue"
        exchange()
"""
UDP_CLIENT = """
import socket, sys
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
    sock.settimeout(1)
    sock.sendto(b"probe", (sys.argv[1], 53))
    assert sock.recv(64) == b"probe"
"""

RULE_REPLY = ('        oifname "br-cp-bk-patch" iifname != "br-cp-bk-patch" '
              'ct state { established, related } ct direction reply return\n')
RULE_DROP = '        oifname "br-cp-bk-patch" iifname != "br-cp-bk-patch" counter drop\n'


def variant_rules(body, prio="-20"):
    return ('destroy table inet cloudpilot_buildkit_ingress\n\n'
            'table inet cloudpilot_buildkit_ingress {\n'
            '    chain forward {\n'
            f'        type filter hook forward priority {prio}; policy accept;\n\n'
            + body + '    }\n}\n')


def run(*args, **kwargs):
    return subprocess.run(args, check=True, text=True, timeout=15, **kwargs)


def ip(ns, *args):
    run("ip", "-n", ns, *args)


def in_ns(ns, *args):
    return ("ip", "netns", "exec", ns, *args)


def verifier(ns, *args):
    return in_ns(ns, sys.executable, "-I", str(POLICY_TOOL), *args)


def check_policy(ns):
    return subprocess.run(
        verifier(ns, "check", "--policy", str(POLICY_FILE)),
        capture_output=True, text=True, timeout=20)


def apply_policy(ns, policy):
    return subprocess.run(
        verifier(ns, "apply", "--policy", str(policy)),
        capture_output=True, text=True, timeout=20)


def add_addresses(ns, interface, ipv4, ipv6):
    ip(ns, "address", "add", ipv4 + "/24", "dev", interface)
    ip(ns, "-6", "address", "add", ipv6 + "/64", "dev", interface, "nodad")
    ip(ns, "link", "set", interface, "up")


def attach(router, endpoint, interface, ipv4, ipv6, bridge=None):
    ip(router, "link", "add", interface, "type", "veth", "peer", "name", "eth0",
       "netns", endpoint)
    if bridge:
        ip(router, "link", "set", interface, "master", bridge)
        ip(router, "link", "set", interface, "up")
    add_addresses(router, bridge or interface, ipv4 + ".1", ipv6 + "::1")
    add_addresses(endpoint, "eth0", ipv4 + ".2", ipv6 + "::2")
    ip(endpoint, "route", "add", "default", "via", ipv4 + ".1")
    ip(endpoint, "-6", "route", "add", "default", "via", ipv6 + "::1")


def stop(process):
    # Idempotent: communicate() may already have closed the streams and
    # reaped the process, and cleanup callbacks can run more than once.
    if process.poll() is None:
        try:
            process.kill()
        except OSError:
            pass
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass
    for stream in (process.stdin, process.stdout):
        try:
            if stream is not None and not stream.closed:
                stream.close()
        except (OSError, ValueError):
            pass


def delete_ns(ns):
    subprocess.run(("ip", "netns", "delete", ns), capture_output=True, timeout=15)


def start_ready(stack, ns, script, *args):
    process = subprocess.Popen(in_ns(ns, sys.executable, "-c", script, *args),
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                               text=True)
    stack.callback(stop, process)
    readable, _, _ = select.select([process.stdout], [], [], 5)
    assert readable and process.stdout.readline().strip() == "ready"
    return process


def probe(ns, address, port, *, reachable=True):
    result = subprocess.run(in_ns(ns, sys.executable, "-c", TCP_CLIENT, address,
                                  str(port)), text=True, capture_output=True, timeout=4)
    assert (result.returncode == 0) == reachable, (address, port, result.stderr)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--disposable-linux-runner", action="store_true", required=True)
    parser.parse_args()
    assert os.geteuid() == 0
    prefix = "cp-fw-" + secrets.token_hex(4)
    router, external, builder, tenant = (prefix + "-" + role for role in "rebw")
    with ExitStack() as stack:
        for ns in (router, external, builder, tenant):
            run("ip", "netns", "add", ns)
            stack.callback(delete_ns, ns)
            # Test addresses and links are unique in this fixture. Avoid
            # waiting for DAD on the automatically generated link-local IPs.
            run(*in_ns(ns, "sysctl"), "-qw", "net.ipv6.conf.default.accept_dad=0")
            ip(ns, "link", "set", "lo", "up")
        nft = in_ns(router, "nft")
        run(*nft, "-f", "-", input=RULES)  # Load before the bridge exists, as on boot.
        run(*nft, "delete", "table", "inet", "cloudpilot_buildkit_ingress")
        run(*in_ns(router, "sysctl"), "-qw", "net.ipv4.ip_forward=1",
            "net.ipv6.conf.all.forwarding=1", "net.ipv6.conf.default.forwarding=1")
        ip(router, "link", "add", BRIDGE, "type", "bridge")
        attach(router, external, "outside", "192.0.2", "fd42:1")
        attach(router, builder, "builder-port", "198.51.100", "fd42:2", BRIDGE)
        attach(router, tenant, "other-bridge", "203.0.113", "fd42:3")
        start_ready(stack, builder, TCP_SERVER, "8443")
        start_ready(stack, tenant, TCP_SERVER, "8443")
        start_ready(stack, external, TCP_SERVER, "443")
        start_ready(stack, external, TCP_SERVER, "53")
        start_ready(stack, external, UDP_SERVER)
        for address in ("198.51.100.2", "fd42:2::2"):
            probe(external, address, 8443)
        established = start_ready(stack, builder, TCP_CLIENT, "192.0.2.2", "443", "hold")

        # A later, permissive forwarding hook models the existing Docker path.
        later_hook = """table inet fixture_forward {
    chain forward {
        type filter hook forward priority 0; policy accept;
    }
}
"""
        run(*nft, "-f", "-", input=later_hook)
        for _ in range(2):
            run(*nft, "-f", "-", input=RULES)

        # The integrity verifier accepts only the exact approved policy.
        # An approved apply is an atomic table replacement, so it is safe
        # while the builder-initiated flow above is still held open.
        approved = check_policy(router)
        if approved.returncode != 0:
            # Surface the live JSON shape for verifier debugging.
            print(run(*nft, "-j", "-s", "list", "table", "inet",
                      "cloudpilot_buildkit_ingress", capture_output=True).stdout)
        assert approved.returncode == 0, approved.stderr
        applied = apply_policy(router, POLICY_FILE)
        assert applied.returncode == 0, applied.stderr
        approved = check_policy(router)
        assert approved.returncode == 0, approved.stderr

        # Weakened, reordered, reprioritized, emptied or missing tables
        # must all fail verification, and the approved rules must be
        # restored and re-verified after each rejection.
        variants = [
            ("empty chain", variant_rules("")),
            ("weakened drop", variant_rules('        oifname "br-cp-bk-patch" counter drop\n')),
            ("reordered rules", variant_rules(RULE_DROP + RULE_REPLY)),
            ("changed priority", variant_rules(RULE_REPLY + RULE_DROP, prio="0")),
        ]
        for label, ruleset in variants:
            run(*nft, "-f", "-", input=ruleset)
            rejected = check_policy(router)
            assert rejected.returncode != 0, label
            run(*nft, "-f", "-", input=RULES)
            restored = check_policy(router)
            assert restored.returncode == 0, (label, restored.stderr)
        run(*nft, "delete", "table", "inet", "cloudpilot_buildkit_ingress")
        missing = check_policy(router)
        assert missing.returncode != 0
        run(*nft, "-f", "-", input=RULES)
        assert check_policy(router).returncode == 0

        # A modified policy file is rejected before nft sees it, and the
        # live table is left untouched.
        with tempfile.NamedTemporaryFile("wb", suffix=".nft") as tampered:
            tampered.write(POLICY_FILE.read_bytes() + b"\n# tampered\n")
            tampered.flush()
            rejected_apply = apply_policy(router, Path(tampered.name))
        assert rejected_apply.returncode != 0, rejected_apply.stdout
        still_approved = check_policy(router)
        assert still_approved.returncode == 0, still_approved.stderr

        # Repeated cleanup of an already-finished client is safe.
        stdout, stderr = established.communicate("continue\n", timeout=5)
        assert established.returncode == 0, (stdout, stderr)
        stop(established)
        stop(established)
        for address in ("198.51.100.2", "fd42:2::2"):
            probe(external, address, 8443, reachable=False)
            probe(tenant, address, 8443, reachable=False)
            probe(router, address, 8443)  # Host-originated traffic uses OUTPUT.
        chain = json.loads(run(*nft, "-j", "list", "chain", "inet",
                               "cloudpilot_buildkit_ingress", "forward",
                               capture_output=True).stdout)
        dropped = [expr["counter"]["packets"] for entry in chain["nftables"]
                   for expr in entry.get("rule", {}).get("expr", []) if "counter" in expr]
        assert len(dropped) == 1 and dropped[0] >= 4, dropped
        for address in ("192.0.2.2", "fd42:1::2"):
            probe(builder, address, 443)
            probe(builder, address, 53)
        run(*in_ns(builder, sys.executable, "-c", UDP_CLIENT, "192.0.2.2"))
        probe(external, "203.0.113.2", 8443)
        probe(external, "fd42:3::2", 8443)

        rejected = subprocess.run((*nft, "-f", "-"), text=True, timeout=5,
                                  input=RULES + "\ndelete table inet fixture_missing\n",
                                  capture_output=True)
        assert rejected.returncode != 0
        run(*nft, "delete", "table", "inet", "fixture_forward")
        run(*nft, "-f", "-", input=later_hook)
        probe(external, "198.51.100.2", 8443, reachable=False)
        run(*nft, "delete", "table", "inet", "cloudpilot_buildkit_ingress")
        probe(external, "198.51.100.2", 8443)
        probe(external, "fd42:2::2", 8443)
    print("BuildKit ingress, established replies, DNS transport, isolation, and rollback passed")


if __name__ == "__main__":
    main()
