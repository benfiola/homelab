#!/bin/sh
set -eu

: "${RUNNERS:?}" "${USERS:?}"

set -f
IFS='
'

# creates the user, or - if it exists already - resets its password
sync_user() {
  name="$1"
  email="$2"
  password="$3"

  if forgejo admin user create \
    --username "${name}" \
    --email "${email}" \
    --password "${password}" \
    --must-change-password=false; then
    return
  fi

  forgejo admin user change-password \
    --username "${name}" \
    --password "${password}" \
    --must-change-password=false
}

# sync runners
for runner in ${RUNNERS}; do
  name="${runner%%:*}"
  file="${runner#*:}"
  until forgejo forgejo-cli actions register --name "${name}" --secret-file "${file}"; do
    echo "registering ${name} failed: trying again"
    sleep 10
  done
done

# sync users
for user in ${USERS}; do
  name="${user%%:*}"
  rest="${user#*:}"
  email="${rest%%:*}"
  file="${rest#*:}"
  until sync_user "${name}" "${email}" "$(cat "${file}")"; do
    echo "syncing ${name} failed: trying again"
    sleep 10
  done
done

sleep infinity
