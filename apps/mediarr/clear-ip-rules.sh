#!/bin/sh
# pod-shared ip rules can survive an unclean gluetun exit and break the next start
# https://github.com/qdm12/gluetun-wiki/blob/main/setup/advanced/kubernetes.md#adding-ipv6-rule--file-exists
table=51820

ip rule del table "${table}"
ip -6 rule del table "${table}"
exit 0
