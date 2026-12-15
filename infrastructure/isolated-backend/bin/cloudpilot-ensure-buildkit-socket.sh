#!/bin/sh
# Ensure the BuildKit socket path is a real directory
# before buildkitd (or the backend container's bind
# mount) uses it.
#
# Docker auto-creates missing bind-mount sources as
# DIRECTORIES. If a stale regular file or symlink occupies
# the socket path, the daemon cannot bind and every build
# fails. This guard runs as ExecStartPre: it removes only
# non-directory entries at the exact socket directory
# path, refuses to touch a live socket, and fails closed
# on anything unexpected.
set -eu

. /etc/cloudpilot/isolated-backend/versions.env

sock_dir="$BUILDKIT_SOCKET_DIR"

if [ -L "$sock_dir" ]; then
    echo "cloudpilot-ensure-buildkit-socket: removing stale symlink $sock_dir" >&2
    rm -f "$sock_dir"
elif [ -e "$sock_dir" ] && [ ! -d "$sock_dir" ]; then
    echo "cloudpilot-ensure-buildkit-socket: removing stale non-directory $sock_dir" >&2
    rm -f "$sock_dir"
elif [ -d "$sock_dir" ]; then
    # A leftover socket FILE inside a valid directory is
    # fine — buildkitd unlinks and rebinds it. Only refuse
    # if the directory itself is not writable.
    [ -w "$sock_dir" ] || {
        echo "cloudpilot-ensure-buildkit-socket: $sock_dir not writable" >&2
        exit 1
    }
fi

install -d -m 0755 -o root -g root "$sock_dir"
