#!/bin/sh
# Hourly (signalwire-tls-reload.timer): restarts the browser profile to load a renewed
# wss.pem, but only when no call is up. Registrations re-establish within seconds.
set -eu
FS=/opt/pstn-signalwire/tls/freeswitch
[ -f "$FS/.reload-pending" ] || exit 0
PW="$(sed -n 's/^SIGNALWIRE_FS_ESL_PASSWORD=//p' /opt/pstn-signalwire/signalwire.env)"
calls="$(docker exec signalwire-freeswitch fs_cli -p "$PW" -x 'show calls count' | grep -o '^[0-9]*' || echo 1)"
if [ "${calls:-1}" = "0" ]; then
  docker exec signalwire-freeswitch fs_cli -p "$PW" -x 'sofia profile signalwire_browser restart' >/dev/null
  rm -f "$FS/.reload-pending"
  echo "signalwire tls: browser profile restarted with the renewed certificate"
else
  echo "signalwire tls: $calls call(s) up; reload deferred"
fi
