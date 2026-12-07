#!/bin/sh
# Fix the empty-advertised-address bug and re-test.
#
# THE BUG: `vars.xml` carried `<X-PRE-PROCESS cmd="set" data="public_ip="/>` as an empty
# placeholder, and it is included AFTER `vars_generated.xml` (which the entrypoint writes with
# the real address). Later assignment wins, so `public_ip` was blanked. The profiles then
# produced `<param name="ext-sip-ip" value=""/>`, and sofia rejects that:
#
#     [DEBUG] sofia.c:4745 ext-sip-ip []
#     [ERR]   sofia.c:5299 Invalid ext-sip-ip
#     [CRIT]  switch_loadable_module.c:1815 Error Loading module mod_sofia.so
#
# which is why `sofia status` said "Command not found" and NOTHING was logged at warning level.
# The lesson: a placeholder is not harmless. `vars.xml` must not define a variable that the
# generated file supplies.

set -u
NEW=/opt/softphone/infra/freeswitch/conf2
COMPOSE=/opt/softphone/infra/compose
IMG=pstn-softphone/freeswitch:1.11.4

echo "############ 1. include the generated vars, and stop blanking public_ip ############"
python3 - "$NEW/freeswitch.xml" "$NEW/vars.xml" <<'PY'
import re, sys

fsx, varsx = sys.argv[1], sys.argv[2]

# freeswitch.xml: the generated file must be included BEFORE vars.xml.
body = open(fsx).read()
if "vars_generated.xml" not in body:
    body = body.replace(
        '<X-PRE-PROCESS cmd="include" data="vars.xml"/>',
        '<X-PRE-PROCESS cmd="include" data="vars_generated.xml"/>\n'
        '  <X-PRE-PROCESS cmd="include" data="vars.xml"/>',
    )
    open(fsx, "w").write(body)
    print("  freeswitch.xml: added vars_generated.xml include (before vars.xml)")
else:
    print("  freeswitch.xml: already includes vars_generated.xml")

# vars.xml: remove the empty public_ip placeholder entirely.
v = open(varsx).read()
before = v
v = re.sub(r'[ \t]*<X-PRE-PROCESS cmd="set" data="public_ip="\s*/>\n', "", v)
if v != before:
    open(varsx, "w").write(v)
    print("  vars.xml: removed the empty public_ip placeholder")
else:
    print("  vars.xml: no empty public_ip placeholder found (check manually)")

# Verify the ordering is right.
fs = open(fsx).read()
gen = fs.find("vars_generated.xml")
var = fs.find('data="vars.xml"')
print("  include order ok:", gen != -1 and var != -1 and gen < var)
PY

echo
echo "############ 2. show what public_ip resolves to ############"
grep -c 'data="public_ip=' "$NEW/vars.xml" || true
echo "  entrypoint writes vars_generated.xml with the address:"
grep -E 'public_ip|esl_password' "$NEW/vars_generated.xml" 2>/dev/null | sed 's/=.*/=<set>/' || echo "    (not yet generated)"

echo
echo "############ 3. re-run as the container does ############"
cd "$COMPOSE" || exit 1
docker compose stop freeswitch >/dev/null 2>&1
sleep 2
set -a; . ./.env; set +a
timeout 40 docker run --rm --network host \
  -e SOFTPHONE_PUBLIC_IP -e FREESWITCH_ESL_PASSWORD \
  -e FREESWITCH_XML_CURL_SECRET -e SOFTPHONE_API_URL \
  -v "$NEW:/etc/freeswitch" \
  -v "$COMPOSE/certs:/etc/freeswitch/tls:ro" \
  "$IMG" -nonat -nf -conf /etc/freeswitch \
    -log /var/lib/freeswitch/log -db /var/lib/freeswitch/db -run /var/lib/freeswitch \
    -u freeswitch -g freeswitch > /tmp/conf3.log 2>&1 || true

echo "  lines: $(wc -l < /tmp/conf3.log)"
echo "  ext-sip-ip as parsed:"
grep -E 'ext-sip-ip' /tmp/conf3.log | head -2 | sed 's/^/    /'
echo "  profiles started:"
grep -oE 'Started Profile [a-z-]+' /tmp/conf3.log | sed 's/^/    /'
grep -q 'Started Profile' /tmp/conf3.log || echo "    NONE"
echo "  errors:"
grep -E '\[ERR\]|\[CRIT\]' /tmp/conf3.log | grep -viE 'SCHED_FIFO|vp8|vp9|opus.conf|SQL ERR' | head -6 | sed 's/^/    /'

echo
echo "############ 4. restart the current stack ############"
docker compose start freeswitch >/dev/null 2>&1
echo done
