#!/bin/sh
# Two jobs:
#   1. Grow the root filesystem to the resized 160 GB volume. Hetzner grows the block device
#      but neither the partition nor the filesystem, so `df` still shows the old 75 GB.
#   2. Run FreeSWITCH's own unmodified `conf/minimal` to decide whether the mod_sofia load
#      failure is a fault in this deployment's config or in the environment.
#
# Shipped as a file rather than typed inline: repeated attempts to send this through a
# PowerShell here-string into `ssh 'bash -s'` were corrupted by CRLF, which is how the first
# two attempts at this test silently did nothing.

set -u

echo "############ 1. grow the filesystem ############"
echo "before: $(df -h / | tail -1)"
DEV=$(findmnt -no SOURCE /)
PART=$(echo "$DEV" | sed 's/[0-9]*$//')
NUM=$(echo "$DEV" | sed 's/.*[^0-9]//')
echo "root device: $DEV  partition: $PART  number: $NUM"

if ! command -v growpart >/dev/null 2>&1; then
  echo "installing cloud-guest-utils for growpart"
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq cloud-guest-utils >/dev/null 2>&1 || true
fi

if command -v growpart >/dev/null 2>&1; then
  growpart "$PART" "$NUM" || echo "  growpart reported nothing to do (or failed) — continuing"
else
  echo "  growpart unavailable"
fi
resize2fs "$DEV" || echo "  resize2fs reported an issue — continuing"
echo "after:  $(df -h / | tail -1)"

echo
echo "############ 2. the decisive test: stock conf/minimal ############"
if [ ! -d /tmp/fsclean/conf/minimal ]; then
  echo "cloning FreeSWITCH v1.11.4 for conf/minimal"
  rm -rf /tmp/fsclean
  git clone -q --depth 1 --branch v1.11.4 https://github.com/signalwire/freeswitch.git /tmp/fsclean || exit 1
fi
echo "conf/minimal present: $(ls /tmp/fsclean/conf/minimal | tr '\n' ' ')"

cd /opt/softphone/infra/compose || exit 1
docker compose stop freeswitch >/dev/null 2>&1
sleep 2

set -a
# shellcheck disable=SC1091
. ./.env
set +a

echo "running stock config as ROOT for 40s..."
timeout 40 docker run --rm --network host \
  -e SOFTPHONE_PUBLIC_IP \
  -e FREESWITCH_ESL_PASSWORD \
  -e FREESWITCH_XML_CURL_SECRET \
  -e SOFTPHONE_API_URL \
  -v /tmp/fsclean/conf/minimal:/etc/freeswitch:ro \
  pstn-softphone/freeswitch:1.11.4 -nf -nonat > /tmp/minimal.log 2>&1 || true
echo "captured $(wc -l < /tmp/minimal.log) lines"

echo
echo "---- loadable modules that initialised ----"
grep -c 'Successfully Loaded \[mod_' /tmp/minimal.log 2>/dev/null || echo 0

echo
echo "---- sofia lines (noise filtered) ----"
grep -i sofia /tmp/minimal.log 2>/dev/null | grep -viE 'Destroying SQL queue|Stopping SQL thread|Waiting for worker|Write (un)?lock' | head -20

echo
echo "---- ERR / CRIT ----"
grep -E '\[ERR\]|\[CRIT\]' /tmp/minimal.log 2>/dev/null | grep -viE 'SCHED_FIFO' | head -15

echo
echo "---- restart the real stack ----"
docker compose start freeswitch >/dev/null 2>&1
echo done
