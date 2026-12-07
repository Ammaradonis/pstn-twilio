#!/bin/sh
# Compose a working config tree from FreeSWITCH's own `conf/minimal`, then overlay only this
# deployment's settings.
#
# Why: `conf/minimal` loads mod_sofia and starts all four profiles (verified). The hand-built
# tree does not, and the divergence has not been pinned to one file after extensive bisection.
# Adopting the known-good tree as the base removes an unknown number of remaining divergences.
# Everything layered on top is a small, reviewable addition.

set -u
SRC=/tmp/fsclean/conf/minimal
OLD=/opt/softphone/infra/freeswitch/conf
NEW=/opt/softphone/infra/freeswitch/conf2
COMPOSE=/opt/softphone/infra/compose
IMG=pstn-softphone/freeswitch:1.11.4

echo "############ 1. start from the working minimal tree ############"
rm -rf "$NEW"
cp -a "$SRC" "$NEW"
rm -rf "$NEW/README.md"
echo "  base files: $(find "$NEW" -type f | wc -l)"

echo
echo "############ 2. overlay this deployment's settings ############"
# Core settings: ours carries the RTP window and session ceilings.
cp "$OLD/autoload_configs/switch.conf.xml" "$NEW/autoload_configs/switch.conf.xml"
# Event socket: ours binds loopback and uses the loopback ACL.
cp "$OLD/autoload_configs/event_socket.conf.xml" "$NEW/autoload_configs/event_socket.conf.xml"
# xml_curl: the API-served directory.
cp "$OLD/autoload_configs/xml_curl.conf.xml" "$NEW/autoload_configs/xml_curl.conf.xml"
# ACLs: ours defines esl-loopback and trusted-carriers; minimal's does not.
cp "$OLD/autoload_configs/acl.conf.xml" "$NEW/autoload_configs/acl.conf.xml"
# Module list: 17 modules, matching the built image.
cp "$OLD/autoload_configs/modules.conf.xml" "$NEW/autoload_configs/modules.conf.xml"
# sofia.conf: ours includes ../sip_profiles/*.xml inside <profiles>.
cp "$OLD/autoload_configs/sofia.conf.xml" "$NEW/autoload_configs/sofia.conf.xml"
# Profiles: derived from minimal, with WSS/TLS/carrier settings.
cp "$OLD/sip_profiles/internal.xml" "$NEW/sip_profiles/internal.xml"
cp "$OLD/sip_profiles/external.xml" "$NEW/sip_profiles/external.xml"
# Dialplan: this deployment's two contexts replace the minimal stubs.
rm -f "$NEW/dialplan/default.xml" "$NEW/dialplan/public.xml"
rm -rf "$NEW/dialplan/public"
for f in "$OLD"/dialplan/*.xml; do cp "$f" "$NEW/dialplan/"; done
echo "  dialplan files: $(ls "$NEW/dialplan" | tr '\n' ' ')"

echo
echo "############ 3. append this deployment's variables ############"
# Everything my profiles and dialplan reference must be defined: an undefined preprocessor
# variable expands to nothing, which is how an empty `sip-port` silently kills a profile.
grep 'X-PRE-PROCESS cmd="set"' "$OLD/vars.xml" > /tmp/myvars.txt
echo "  carrying $(wc -l < /tmp/myvars.txt) variable definitions"
python3 - "$NEW/vars.xml" /tmp/myvars.txt <<'PY'
import sys
target, extra = sys.argv[1], sys.argv[2]
body = open(target).read()
add = open(extra).read()
# Insert before the closing tag so later assignments win over minimal's defaults.
i = body.rfind("</include>")
body = body[:i] + "\n  <!-- overlays from the hand-built tree -->\n" + add + body[i:]
open(target, "w").write(body)
print("  vars.xml now defines:", body.count('X-PRE-PROCESS cmd="set"'), "variables")
PY

echo
echo "############ 4. XML validity ############"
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
[ $? -ne 0 ] && { echo "aborting: invalid XML"; exit 1; }

echo
echo "############ 5. run it, as the container does (privilege drop) ############"
cd "$COMPOSE" || exit 1
docker compose stop freeswitch >/dev/null 2>&1
sleep 2
sed -i 's|name="loglevel" value="[a-z]*"|name="loglevel" value="debug"|' "$NEW/autoload_configs/switch.conf.xml"
set -a; . ./.env; set +a
timeout 40 docker run --rm --network host \
  -e SOFTPHONE_PUBLIC_IP -e FREESWITCH_ESL_PASSWORD \
  -e FREESWITCH_XML_CURL_SECRET -e SOFTPHONE_API_URL \
  -v "$NEW:/etc/freeswitch" \
  -v "$COMPOSE/certs:/etc/freeswitch/tls:ro" \
  "$IMG" -nonat -nf -conf /etc/freeswitch \
    -log /var/lib/freeswitch/log -db /var/lib/freeswitch/db -run /var/lib/freeswitch \
    -u freeswitch -g freeswitch > /tmp/conf2.log 2>&1 || true

echo "  lines: $(wc -l < /tmp/conf2.log)"
echo "  profiles started:"
grep -oE 'Started Profile [a-z-]+' /tmp/conf2.log | sed 's/^/    /'
grep -q 'Started Profile' /tmp/conf2.log || echo "    NONE"
echo "  mod_sofia outcome:"
grep -iE 'mod_sofia' /tmp/conf2.log | grep -iE 'unloaded|Load|error' | head -3 | sed 's/^/    /'

echo
echo "############ 6. restart the current stack ############"
docker compose start freeswitch >/dev/null 2>&1
echo done
