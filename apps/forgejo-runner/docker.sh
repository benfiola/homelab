#!/bin/sh
set -eu

: "${DEVICE:?}"

mkdir -p /var/lib/docker
mount -t ext4 "${DEVICE}" /var/lib/docker

exec dockerd-entrypoint.sh "$@"
