#!/bin/bash
# syncs FROM, a folder of the encrypted backblaze assets bucket SOURCE, into DATA_DIR, only FILES of it
# if given. anything else in DATA_DIR is deleted. if the sync fails, what is already there is used as it is
set -eu
: "${SOURCE:?}" "${FROM:?}" "${ENCRYPTION_KEY:?}" "${DATA_DIR:?}"

set -f
IFS='
'

export RCLONE_CONFIG_SOURCE_TYPE=b2
export RCLONE_CONFIG_SOURCECRYPT_TYPE=crypt
# the names of files are encrypted, and those of directories aren't
export RCLONE_CONFIG_SOURCECRYPT_DIRECTORY_NAME_ENCRYPTION=false
export RCLONE_CONFIG_SOURCECRYPT_REMOTE="source:${SOURCE}"
RCLONE_CONFIG_SOURCECRYPT_PASSWORD="$(rclone obscure "${ENCRYPTION_KEY}")"
export RCLONE_CONFIG_SOURCECRYPT_PASSWORD

# with includes, everything else is excluded (and so deleted)
filters=()
for file in ${FILES:-}; do
  filters+=("--include=/${file}")
done
if [ "${#filters[@]}" -gt 0 ]; then
  filters+=(--delete-excluded)
fi

mkdir -p "${DATA_DIR}"
echo "Syncing from ${SOURCE} to ${DATA_DIR}..."
if ! rclone sync "sourcecrypt:${FROM}" "${DATA_DIR}" --stats=30s --stats-one-line -v "${filters[@]}"; then
  echo "WARNING: sync failed, any files already present may be out of date" >&2
fi

missing=0
if [ -n "${FILES:-}" ]; then
  for file in ${FILES}; do
    if [ ! -f "${DATA_DIR}/${file}" ]; then
      echo "ERROR: ${file} is missing" >&2
      missing=1
    fi
  done
elif [ -z "$(ls -A "${DATA_DIR}")" ]; then
  echo "ERROR: ${DATA_DIR} is empty" >&2
  missing=1
fi
exit "${missing}"
