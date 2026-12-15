#!/bin/sh
set -u
: "${ROUTING_TABLE:?}" "${VPN_INTERFACE:?}" "${MSS:?}"

while true; do
  current="$(ip route show table "${ROUTING_TABLE}" 2>/dev/null | grep '^default')"
  if ! echo "${current}" | grep -q "advmss ${MSS}"; then
    if ip route change default dev "${VPN_INTERFACE}" advmss "${MSS}" table "${ROUTING_TABLE}" 2>/dev/null; then
      echo "$(date '+%Y-%m-%dT%H:%M:%S%z') applied advmss ${MSS} to table ${ROUTING_TABLE} route (was: ${current:-<none>})"
    fi
  fi
  sleep 5
done
