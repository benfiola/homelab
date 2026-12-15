#!/bin/bash
set -eu
: "${ASSET_SERVER:?}" "${DATA_DIR:?}" "${FILES:?}"

set -f
IFS='
'

echo "Downloading from ${ASSET_SERVER} to ${DATA_DIR}..."

for file in ${FILES}; do
  dest="${DATA_DIR}/${file}"

  if [ -f "${dest}" ]; then
    echo "  ${file}: already exists, skipping"
    continue
  fi

  echo "  Downloading ${file}..."
  mkdir -p "$(dirname "${dest}")"
  curl -fSL --retry 3 --retry-delay 5 -o "${dest}" "${ASSET_SERVER}/${file}"
done

echo "Download complete"
