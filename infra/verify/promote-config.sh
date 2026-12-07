#!/bin/sh
# Promote the working composed tree to the live config, then verify in the real container.
#
# State: conf2 loads mod_sofia and starts both profiles (verified as the freeswitch user).
# One module still fails — mod_local_stream, because no local_stream.conf exists — and that is
# fixed here by giving it a valid config rather than by removing the module, so the build-time
# assertion that the build and runtime module lists agree continues to hold.

set -u
CONF=/opt/softphone/infra/freeswitch/conf
NEW=/opt/softphone/infra/freeswitch/conf2
COMPOSE=/opt/softphone/infra/compose

echo "############ 1. local_stream.conf.xml ############"
# Music-on-hold assets are not installed (the stock sounds tree is not part of this image), so
# point the stream at a directory that exists. The module then loads; MOH is silent, which is
# the honest state until real audio is added. `sounds_dir` is deliberately NOT used here because
# that path does not exist in this image — that omission is what failed the module before.
cat > "$NEW/autoload_configs/local_stream.conf.xml" <<'EOF'
<configuration name="local_stream.conf" description="Stream files from local disk">
  <!-- No music-on-hold assets are installed in this image, so the stream points at an
       existing directory rather than a sounds tree that does not exist. Without this file
       mod_local_stream fails to initialise and refuses to load. -->
  <directory name="default" path="/var/lib/freeswitch/recordings" rate="8000">
  </directory>
</configuration>
EOF
echo "  written"

echo
echo "############ 2. validate XML ############"
python3 - "$NEW" <<'PY'
import glob, sys, xml.etree.ElementTree as ET
bad = 0
for f in sorted(glob.glob(sys.argv[1] + "/**/*.xml", recursive=True)):
    try:
        ET.parse(f)
    except Exception as e:
        print("  INVALID", f, e); bad = 1
print("  all XML parses" if not bad else "  FAILURES")
sys.exit(bad)
PY
[ $? -ne 0 ] && { echo "aborting"; exit 1; }

echo
echo "############ 3. promote conf2 -> conf (backup kept) ############"
STAMP=$(date +%Y%m%d%H%M%S)
mv "$CONF" "/opt/softphone/infra/freeswitch/conf.bak.$STAMP"
cp -a "$NEW" "$CONF"
echo "  live config replaced; backup at conf.bak.$STAMP"
echo "  files now: $(find "$CONF" -type f | wc -l)"
ls "$CONF/autoload_configs" | tr '\n' ' '; echo

echo
echo "############ 4. restart the real container ############"
cd "$COMPOSE" || exit 1
docker compose up -d --force-recreate freeswitch >/dev/null 2>&1
sleep 60

echo "  health: $(docker inspect --format '{{.State.Health.Status}}' softphone-freeswitch)"
echo "  restart count: $(docker inspect --format '{{.RestartCount}}' softphone-freeswitch)"
echo
echo "  sofia status:"
docker exec softphone-freeswitch sh -c 'fs_cli -p "$FREESWITCH_ESL_PASSWORD" -x "sofia status" 2>&1' | head -10
echo
echo "  listeners:"
ss -lntu | grep -E '7443|5060|5070' || echo "    NONE"
echo
echo "  modules loaded:"
docker exec softphone-freeswitch sh -c 'fs_cli -p "$FREESWITCH_ESL_PASSWORD" -x "show modules" 2>/dev/null | tail -n +2 | awk -F, "{print \$4}" | sort -u | grep -c "mod_"'
echo
echo "  gateway:"
docker exec softphone-freeswitch sh -c 'fs_cli -p "$FREESWITCH_ESL_PASSWORD" -x "sofia status gateway bulkvs" 2>&1' | grep -iE 'State|Status|Realm|Proxy|Host' | head -6
