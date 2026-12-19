#!/bin/sh
set -eu

: "${SECRET_FILE:?}" "${SERVER_URL:?}" "${CONFIG_FILE:?}" "${CACHE_DIR:?}" "${JOB_IMAGE:?}" "${CAPACITY:?}" "${NIX_VOLUME:?}" "${SHARED_DIR:?}"

secret="$(cat "${SECRET_FILE}")"
uuid="$(printf %.16s "${secret}" | od -An -tx1 | tr -d ' \n' |
  sed -E 's/^(.{8})(.{4})(.{4})(.{4})(.{12})$/\1-\2-\3-\4-\5/')"

cat > "${CONFIG_FILE}" <<EOF
runner:
  capacity: ${CAPACITY}
  envs:
    DOCKER_HOST: tcp://localhost:2376
    DOCKER_TLS_VERIFY: "1"
    DOCKER_CERT_PATH: /certs/client
  labels:
    - ubuntu-latest:docker://${JOB_IMAGE}
cache:
  dir: ${CACHE_DIR}
server:
  connections:
    forgejo:
      url: ${SERVER_URL}
      uuid: ${uuid}
      token: ${secret}
container:
  network: host
  options: -v /certs/client:/certs/client -v ${SHARED_DIR}:${SHARED_DIR}:ro -v ${SHARED_DIR}/buildkitd.default.toml:/root/.docker/buildx/buildkitd.default.toml:ro -v ${NIX_VOLUME}:/nix
  valid_volumes:
    - /certs/client
    - ${SHARED_DIR}
    - ${SHARED_DIR}/buildkitd.default.toml
    - ${NIX_VOLUME}
EOF

until nc -z localhost 2376; do
  echo "waiting for docker"
  sleep 2
done

exec forgejo-runner --config "${CONFIG_FILE}" daemon
