#!/bin/sh
# registers each runner (`name:secret-file`, as arguments) with the server for every repository,
# then idles: a container that exits is restarted, and registering again changes nothing
set -u

for runner in "$@"; do
  name="${runner%%:*}"
  file="${runner#*:}"
  until forgejo forgejo-cli actions register --name "${name}" --secret-file "${file}"; do
    echo "registering ${name} failed: trying again"
    sleep 10
  done
done

sleep infinity
