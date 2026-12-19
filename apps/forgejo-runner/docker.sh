#!/bin/sh
set -eu

: "${DEVICE:?}" "${CA_FILE:?}" "${REGISTRY:?}" "${SHARED_DIR:?}"

mkdir -p "/etc/docker/certs.d/${REGISTRY}"
cp "${CA_FILE}" "/etc/docker/certs.d/${REGISTRY}/ca.crt"

mkdir -p "${SHARED_DIR}"
cp "${CA_FILE}" "${SHARED_DIR}/ca.crt"
cat > "${SHARED_DIR}/buildkitd.default.toml" <<EOF
[registry."${REGISTRY}"]
  ca = ["${SHARED_DIR}/ca.crt"]
EOF

mkdir -p /var/lib/docker
mount -t ext4 "${DEVICE}" /var/lib/docker

exec dockerd-entrypoint.sh "$@"
