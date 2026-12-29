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


RULES = Path(__file__).with_name("cloudpilot-buildkit-ingress.nft").read_text()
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


def run(*args, **kwargs):
    return subprocess.run(args, check=True, text=True, timeout=15, **kwargs)


def ip(ns, *args):
    run("ip", "-n", ns, *args)


def in_ns(ns, *args):
    return ("ip", "netns", "exec", ns, *args)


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
    if process.poll() is None:
        process.kill()
        process.wait(timeout=5)
    process.stdin.close()
    process.stdout.close()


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
            stack.callback(run, "ip", "netns", "delete", ns)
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
        stdout, stderr = established.communicate("continue\n", timeout=5)
        assert established.returncode == 0, (stdout, stderr)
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
