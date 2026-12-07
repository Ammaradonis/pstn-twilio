#!/bin/sh
# Get mod_sofia's actual load error.
#
# `load mod_sofia` returns only "-ERR [module load file routine returned an error]": the generic
# wrapper. The module's own message is written to the console/log at the level configured in
# switch.conf. This raises it to debug, restarts, and collects everything that mentions sofia.

set -u

CONF=/opt/softphone/infra/freeswitch/conf
SW="$CONF/autoload_configs/switch.conf.xml"
COMPOSE=/opt/softphone/infra/compose
OUT=/tmp/sofia-debug.txt

echo "===== switch.conf.xml present? ====="
ls -l "$SW" || exit 1

echo "===== raise to debug ====="
sed -i 's|name="loglevel" value="[a-z]*"|name="loglevel" value="debug"|' "$SW"
grep loglevel "$SW"

echo "===== restart ====="
cd "$COMPOSE" && docker compose restart freeswitch >/dev/null 2>&1
sleep 50

echo "===== force a load attempt ====="
docker exec softphone-freeswitch sh -c 'fs_cli -p "$FREESWITCH_ESL_PASSWORD" -x "load mod_sofia" 2>&1' || true
sleep 3

echo "===== collect ====="
docker logs softphone-freeswitch > "$OUT" 2>&1
echo "  $OUT has $(wc -l < "$OUT") lines"

echo
echo "----- lines mentioning sofia (excluding profile SQL teardown noise) -----"
grep -i 'sofia' "$OUT" > /tmp/s1.txt || true
grep -vE 'Destroying SQL queue|Stopping SQL thread|Waiting for worker|Write (un)?lock' /tmp/s1.txt > /tmp/s2.txt || true
head -40 /tmp/s2.txt

echo
echo "----- all ERR/CRIT (excluding SCHED_FIFO) -----"
grep -E '\[ERR\]|\[CRIT\]' "$OUT" > /tmp/e.txt || true
grep -viE 'SCHED_FIFO|scheduler' /tmp/e.txt > /tmp/e2.txt || true
head -30 /tmp/e2.txt

echo
echo "===== restore loglevel ====="
sed -i 's|name="loglevel" value="debug"|name="loglevel" value="warning"|' "$SW"
grep loglevel "$SW"
