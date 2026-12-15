#!/bin/sh
set -eu
: "${PASSWORD_FILE:?}" "${PASSWORD_HOME_ASSISTANT:?}" "${PASSWORD_FRIGATE:?}"

touch "${PASSWORD_FILE}"
chmod 0700 "${PASSWORD_FILE}"
/usr/bin/mosquitto_passwd -b "${PASSWORD_FILE}" home-assistant "${PASSWORD_HOME_ASSISTANT}"
/usr/bin/mosquitto_passwd -b "${PASSWORD_FILE}" frigate "${PASSWORD_FRIGATE}"
