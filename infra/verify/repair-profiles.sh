#!/bin/sh
# Repair the sip_profiles directory and report the profile-load failure.
#
# The host's config directory has been moved around by earlier bisection steps, so this
# first puts it back into a known-good shape from the copies kept in /opt/softphone-src
# (the authoritative tree that was shipped), then reproduces the failure with debug logging
# and prints the reason.

set -u

CONF=/opt/softphone/infra/freeswitch/conf
D="$CONF/sip_profiles"

echo "===== current sip_profiles state ====="
ls -la "$D" 2>/dev/null || echo "  (missing)"
echo "===== stray backups ====="
ls -la /tmp/*.bak 2>/dev/null || echo "  none"

echo
echo "===== restore from the shipped tree ====="
# The tarball we shipped last is the authority; re-extract just sip_profiles from it if
# a pristine copy is available, otherwise leave what is there.
if [ -d /opt/softphone-src ]; then
  cp -f /opt/softphone-src/internal.xml "$D/internal.xml" 2>/dev/null || true
  cp -f /opt/softphone-src/external.xml "$D/external.xml" 2>/dev/null || true
fi
# Whatever happened, put back anything that is sitting in /tmp as a .bak
[ -f /tmp/external.xml.bak ] && mv /tmp/external.xml.bak "$D/external.xml"
[ -f /tmp/internal.xml.bak ] && mv /tmp/internal.xml.bak "$D/internal.xml"
ls -la "$D"

echo
echo "===== is external.xml actually there now? ====="
test -f "$D/external.xml" && echo "  yes" || echo "  NO — only internal.xml will be loaded"

echo
echo "===== restart with debug logging ====="
A="$CONF/autoload_configs/switch.conf.xml"
sed -i 's|<param name="loglevel" value="warning"/>|<param name="loglevel" value="debug"/>|' "$A"
cd /opt/softphone/infra/compose && docker compose restart freeswitch >/dev/null 2>&1
sleep 45

echo "===== sofia status ====="
docker exec softphone-freeswitch sh -c 'fs_cli -p "$FREESWITCH_ESL_PASSWORD" -x "sofia status" 2>&1' | head -6

echo
echo "===== debug log: anything about profiles/TLS/WSS ====="
docker logs softphone-freeswitch 2>&1 |
  grep -iE 'sofia|profile|wss|7443|tls|candidate|acl|Cannot|switch_xml' |
  tail -30

sed -i 's|<param name="loglevel" value="debug"/>|<param name="loglevel" value="warning"/>|' "$A"
echo
echo "===== loglevel restored to warning ====="
