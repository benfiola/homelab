#!/bin/sh
set -eu

: "${DEVICE:?}"

# busybox's blkid exits 0 for a blank device, so ask for its filesystem type instead
if [ -z "$(blkid -o value -s TYPE "${DEVICE}")" ]; then
  echo "formatting ${DEVICE}"
  mkfs.ext4 -q -F -E lazy_itable_init=1,nodiscard "${DEVICE}"
fi
