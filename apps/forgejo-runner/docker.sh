#!/bin/sh
set -eu

: "${DEVICE:?}" "${CA_FILE:?}" "${REGISTRY:?}"

mkdir -p "/etc/docker/certs.d/${REGISTRY}"
cp "${CA_FILE}" "/etc/docker/certs.d/${REGISTRY}/ca.crt"

mkdir -p /var/lib/docker
mount -t ext4 "${DEVICE}" /var/lib/docker

exec dockerd-entrypoint.sh "$@"
