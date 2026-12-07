#!/bin/sh
# Is the mod_sofia load failure caused by the privilege drop?
#
# The previous attempt was inconclusive: `switch.conf.xml` sets loglevel=warning, which
# suppresses the NOTICE lines that report "Started Profile ..." and module loads. Both runs
# therefore looked identical and empty while modules were in fact loading. This raises the
# level to debug for the duration and restores it afterwards.

set -u
COMPOSE=/opt/softphone/infra/compose
CONF=/opt/softphone/infra/freeswitch/conf
CERTS="$COMPOSE/certs"
SW="$CONF/autoload_configs/switch.conf.xml"
IMG=pstn-softphone/freeswitch:1.11.4

cd "$COMPOSE" || exit 1
docker compose stop freeswitch >/dev/null 2>&1
sleep 2

echo "=== raising loglevel to debug ==="
sed -i 's|name="loglevel" value="[a-z]*"|name="loglevel" value="debug"|' "$SW"
grep -o 'loglevel" value="[a-z]*' "$SW"

set -a
. ./.env
set +a

run_variant() {
  label="$1"
  shift
  log="/tmp/vd-$label.log"
  echo
  echo "=============================== $label ==============================="
  timeout 40 docker run --rm --network host \
    -e SOFTPHONE_PUBLIC_IP \
    -e FREESWITCH_ESL_PASSWORD \
    -e FREESWITCH_XML_CURL_SECRET \
    -e SOFTPHONE_API_URL \
    -v "$CONF:/etc/freeswitch" \
    -v "$CERTS:/etc/freeswitch/tls:ro" \
    "$IMG" -nonat -nf \
      -conf /etc/freeswitch \
      -log /var/lib/freeswitch/log \
      -db /var/lib/freeswitch/db \
      -run /var/lib/freeswitch \
      "$@" > "$log" 2>&1 || true
  echo "  lines: $(wc -l < "$log")"
  echo "  mod_sofia load outcome:"
  grep -iE 'mod_sofia' "$log" 2>/dev/null | grep -iE 'unloaded|load|error' | head -4 | sed 's/^/    /'
  echo "  profiles started:"
  grep -oE 'Started Profile [a-z-]+' "$log" 2>/dev/null | sed 's/^/    /'
  grep -q 'Started Profile' "$log" 2>/dev/null || echo "    NONE"
}

run_variant "as-root"
run_variant "as-freeswitch" -u freeswitch -g freeswitch

echo
echo "=== restoring loglevel to warning ==="
sed -i 's|name="loglevel" value="debug"|name="loglevel" value="warning"|' "$SW"
grep -o 'loglevel" value="[a-z]*' "$SW"
docker compose start freeswitch >/dev/null 2>&1
echo done
