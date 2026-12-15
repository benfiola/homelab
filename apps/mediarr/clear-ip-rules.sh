#!/bin/sh
# pod-shared ip rules can survive an unclean gluetun exit and break the next start
# https://github.com/qdm12/gluetun-wiki/blob/main/setup/advanced/kubernetes.md#adding-ipv6-rule--file-exists
set -u
: "${ROUTING_TABLE:?}"

ip rule del table "${ROUTING_TABLE}"
ip -6 rule del table "${ROUTING_TABLE}"
exit 0
