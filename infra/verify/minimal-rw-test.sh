#!/bin/sh
# Diagnose the previous minimal-config test and re-run it correctly.
#
# The first two attempts each produced exactly one log line and printed nothing useful,
# because the log content was never shown and `/etc/freeswitch` was mounted READ-ONLY.
# FreeSWITCH writes core.db and its log directory, so a read-only config mount aborts it
# immediately with a single line. Copy the config somewhere writable and mount that.

set -u
COMPOSE=/opt/softphone/infra/compose
IMG=pstn-softphone/freeswitch:1.11.4

echo "############ what did the failed run actually say? ############"
cat /tmp/minimal.log 2>/dev/null || echo "(no log)"

echo
echo "############ is the block device actually 160 GB? ############"
lsblk -b -o NAME,SIZE,TYPE /dev/sda 2>/dev/null | head -4
echo "device bytes: $(blockdev --getsize64 /dev/sda 2>/dev/null)"
echo "partition 1 bytes: $(blockdev --getsize64 /dev/sda1 2>/dev/null)"
echo "df: $(df -h / | tail -1)"

echo
echo "############ rebuild the minimal config in a WRITABLE location ############"
rm -rf /tmp/minimal-rw
cp -a /tmp/fsclean/conf/minimal /tmp/minimal-rw || exit 1
mkdir -p /tmp/minimal-rw/log /tmp/minimal-rw/db
chmod -R a+rwX /tmp/minimal-rw
echo "prepared: $(ls /tmp/minimal-rw | tr '\n' ' ')"

echo
echo "############ run it as root (no privilege drop, writable config) ############"
cd "$COMPOSE" || exit 1
docker compose stop freeswitch >/dev/null 2>&1
sleep 2
set -a
. ./.env
set +a
echo "SOFTPHONE_PUBLIC_IP is set: $([ -n "${SOFTPHONE_PUBLIC_IP:-}" ] && echo yes || echo NO)"

timeout 40 docker run --rm --network host \
  -e SOFTPHONE_PUBLIC_IP \
  -e FREESWITCH_ESL_PASSWORD \
  -e FREESWITCH_XML_CURL_SECRET \
  -e SOFTPHONE_API_URL \
  -v /tmp/minimal-rw:/etc/freeswitch \
  "$IMG" -nf -nonat > /tmp/minimal2.log 2>&1 || true

echo "captured $(wc -l < /tmp/minimal2.log) lines"
echo
echo "---- first 5 lines (what stopped it last time) ----"
head -5 /tmp/minimal2.log

echo
echo "---- loadable modules that initialised ----"
grep -c 'Successfully Loaded \[mod_' /tmp/minimal2.log 2>/dev/null || echo 0

echo
echo "---- sofia lines ----"
grep -i sofia /tmp/minimal2.log 2>/dev/null | grep -viE 'Destroying SQL queue|Stopping SQL thread|Waiting for worker|Write (un)?lock' | head -20

echo
echo "---- ERR / CRIT ----"
grep -E '\[ERR\]|\[CRIT\]' /tmp/minimal2.log 2>/dev/null | grep -viE 'SCHED_FIFO' | head -15

echo
echo "############ restart the real stack ############"
docker compose start freeswitch >/dev/null 2>&1
echo done
