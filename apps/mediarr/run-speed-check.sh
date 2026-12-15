#!/bin/sh
# downloads (up to) a fixed number of bytes through the vpn within a time budget.
# exits non-zero when the vpn is too slow - used as a liveness probe so that a
# slow vpn server results in a gluetun restart (and a new server).
set -u
: "${SPEED_CHECK_URL:?}" "${SPEED_CHECK_BYTES:?}" "${SPEED_CHECK_SECONDS:?}"

received="$(timeout "${SPEED_CHECK_SECONDS}" wget -q -O - "${SPEED_CHECK_URL}" 2>/dev/null | head -c "${SPEED_CHECK_BYTES}" | wc -c)"
if [ "${received}" -lt "${SPEED_CHECK_BYTES}" ]; then
  echo "vpn too slow: received ${received}/${SPEED_CHECK_BYTES} bytes in ${SPEED_CHECK_SECONDS}s"
  exit 1
fi
echo "vpn ok: received ${SPEED_CHECK_BYTES} bytes within ${SPEED_CHECK_SECONDS}s"
