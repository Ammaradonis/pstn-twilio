#!/bin/sh
# Capture why mod_sofia refuses to load.
#
# Nothing the running container logs contains the reason: the module simply never appears and
# no error line is emitted at the configured log level. This runs FreeSWITCH in the FOREGROUND
# with debug logging, so every module load attempt and its failure are on stdout.

set -u

COMPOSE=/opt/softphone/infra/compose
CONF=/opt/softphone/infra/freeswitch/conf
CERTS="$COMPOSE/certs"
IMG=pstn-softphone/freeswitch:1.11.4
OUT=/tmp/fsboot.log

echo "===== stop the compose FreeSWITCH so ports are free ====="
cd "$COMPOSE" && docker compose stop freeswitch >/dev/null 2>&1
sleep 2

echo "===== raise the core log level to debug ====="
sed -i 's|<param name="loglevel" value="warning"/>|<param name="loglevel" value="debug"/>|' \
  "$CONF/autoload_configs/switch.conf.xml"

echo "===== run FreeSWITCH in the foreground for 45 seconds ====="
set -a
# shellcheck disable=SC1091
. "$COMPOSE/.env"
set +a

timeout 45 docker run --rm --network host \
  -e SOFTPHONE_PUBLIC_IP \
  -e FREESWITCH_ESL_PASSWORD \
  -e FREESWITCH_XML_CURL_SECRET \
  -e SOFTPHONE_API_URL \
  -v "$CONF:/etc/freeswitch" \
  -v "$CERTS:/etc/freeswitch/tls:ro" \
  "$IMG" -nf -nonat > "$OUT" 2>&1 || true

echo "  captured $(wc -l < "$OUT") lines"

echo
echo "===== anything naming sofia / the profiles ====="
grep -inE 'sofia|profile|wss|7443|candidate|tls' "$OUT" | tail -30

echo
echo "===== generic module / config errors ====="
grep -inE '\[ERR\]|\[CRIT\]|Cannot|Invalid|unable to|failed' "$OUT" | grep -viE 'SCHED_FIFO|scheduler' | tail -25

echo
echo "===== restore log level and restart the stack ====="
sed -i 's|<param name="loglevel" value="debug"/>|<param name="loglevel" value="warning"/>|' \
  "$CONF/autoload_configs/switch.conf.xml"
cd "$COMPOSE" && docker compose start freeswitch >/dev/null 2>&1
echo "  restarted"
