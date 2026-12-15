#!/bin/bash
set -eu
: "${DATA_DIR:?}" "${INITIALIZED_FILE:?}"

echo "initializing data volume"
mkdir -p "${DATA_DIR}/usenet/incomplete/movies"
mkdir -p "${DATA_DIR}/usenet/incomplete/tv"
mkdir -p "${DATA_DIR}/usenet/complete/movies"
mkdir -p "${DATA_DIR}/usenet/complete/tv"
mkdir -p "${DATA_DIR}/torrents/movies"
mkdir -p "${DATA_DIR}/torrents/tv"
mkdir -p "${DATA_DIR}/media/movies"
mkdir -p "${DATA_DIR}/media/tv"
mkdir -p "${DATA_DIR}/loudnorm"
touch "${INITIALIZED_FILE}"
echo "data volume initialized"
sleep infinity
