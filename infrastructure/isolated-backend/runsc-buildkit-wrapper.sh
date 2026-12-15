#!/bin/sh
# CloudPilot BuildKit OCI runtime wrapper.
#
# gVisor's --overlay2 defaults to "root:self", which keeps
# container rootfs writes in a sandbox-local tmpfs overlay
# destroyed with the container. BuildKit's snapshotter
# requires RUN-step writes to propagate to the host
# snapshot directory or the exported image loses them
# (e.g. `npm ci` succeeds but `node_modules` is empty in
# the next step). --overlay2=none preserves the gVisor
# sandbox while letting writes reach the host fs.
#
# This wrapper is invoked BY buildkitd as the OCI runtime
# binary for build containers only; it does not change the
# runtime used for deployed application workloads.
set -eu

exec /usr/local/bin/runsc --overlay2=none "$@"
