#!/bin/sh
set -eu
: "${SOURCE_DIR:?}" "${TARGET_DIR:?}"

cp "${SOURCE_DIR}"/* "${TARGET_DIR}/"
