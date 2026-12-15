#!/bin/sh
set -eu

: "${RUNNERS:?}"

set -f
IFS='
'

for runner in ${RUNNERS}; do
  name="${runner%%:*}"
  file="${runner#*:}"
  until forgejo forgejo-cli actions register --name "${name}" --secret-file "${file}"; do
    echo "registering ${name} failed: trying again"
    sleep 10
  done
done

sleep infinity
