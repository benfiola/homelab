#!/bin/bash
set -eu
: "${INITIALIZED_FILE:?}" "${TIMEOUT:?}"

elapsed=0
while [ ! -f "${INITIALIZED_FILE}" ]; do
  if [ "${elapsed}" -ge "${TIMEOUT}" ]; then
    echo "${INITIALIZED_FILE}: timeout after ${elapsed}s"
    exit 1
  fi
  echo "[${elapsed}s] ${INITIALIZED_FILE}: not found"
  sleep 1
  elapsed=$((elapsed + 1))
done
echo "${INITIALIZED_FILE}: found"
