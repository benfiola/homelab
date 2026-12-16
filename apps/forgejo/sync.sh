#!/bin/sh
set -eu

: "${RUNNERS:?}" "${USERS:?}"

set -f
IFS='
'

sync_user() {
  name="$1"
  email="$2"
  password="$3"

  if output="$(forgejo admin user create \
    --username "${name}" \
    --email "${email}" \
    --password "${password}" \
    --must-change-password=false 2>&1)"; then
    echo "${output}"
    return
  fi

  # a user that exists already is expected: anything else is a real failure
  case "${output}" in
  *"user already exists"*) ;;
  *)
    echo "${output}" >&2
    return 1
    ;;
  esac

  forgejo admin user change-password \
    --username "${name}" \
    --password "${password}" \
    --must-change-password=false
}

# sync runners
for runner in ${RUNNERS}; do
  name="${runner%%:*}"
  file="${runner#*:}"
  until forgejo forgejo-cli actions register --keep-labels --name "${name}" --secret-file "${file}" > /dev/null; do
    echo "registering ${name} failed: trying again"
    sleep 10
  done
  echo "runner '${name}' has been successfully registered!"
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
