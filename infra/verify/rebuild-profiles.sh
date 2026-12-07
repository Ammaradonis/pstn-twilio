#!/bin/sh
# Build the SIP profiles from FreeSWITCH's own vanilla files.
#
# Hand-written profiles had mod_sofia refusing to load with no diagnostic anywhere — the
# module simply does not appear and there is no error line. Rather than keep guessing which
# of ~25 parameters is fatal, this starts from `conf/vanilla/sip_profiles/*.xml`, which are
# known to load, and applies only the changes this deployment needs. Anything that then breaks
# is a change made here, and can be bisected one line at a time.

set -u

CONF=/opt/softphone/infra/freeswitch/conf
D="$CONF/sip_profiles"
SRC=/tmp/fsclean/conf/vanilla/sip_profiles

mkdir -p "$D"

echo "===== 1. show the vanilla parameters that matter ====="
grep -nE 'name="(context|sip-port|ext-sip-ip|ext-rtp-ip|ws-binding|wss-binding|tls-cert-dir|tls-version|apply-candidate-acl|apply-inbound-acl|auth-calls|inbound-codec-prefs|inbound-late-negotiation|dtmf-type)"' "$SRC/internal.xml" | sed 's/^/  internal: /'
grep -nE 'name="(context|sip-port|ext-sip-ip|ext-rtp-ip|apply-inbound-acl|auth-calls|inbound-codec-prefs)"' "$SRC/external.xml" | sed 's/^/  external: /'

echo
echo "===== 2. build internal.xml from vanilla ====="
cp "$SRC/internal.xml" "$D/internal.xml"

# Only the changes this deployment actually needs. Each is a single, reviewable edit.
sed -i \
  -e 's|<param name="context" value="default"/>|<param name="context" value="softphone-internal"/>|' \
  -e 's|<param name="sip-port" value="5060"/>|<param name="sip-port" value="5070"/>|' \
  -e 's|<param name="ext-rtp-ip" value="autonat"/>|<param name="ext-rtp-ip" value="$${public_ip}"/>|' \
  -e 's|<param name="ext-sip-ip" value="autonat"/>|<param name="ext-sip-ip" value="$${public_ip}"/>|' \
  -e 's|<param name="inbound-codec-prefs" value="[^"]*"/>|<param name="inbound-codec-prefs" value="PCMU,OPUS"/>|' \
  -e 's|<param name="outbound-codec-prefs" value="[^"]*"/>|<param name="outbound-codec-prefs" value="PCMU,OPUS"/>|' \
  -e 's|<param name="inbound-late-negotiation" value="true"/>|<param name="inbound-late-negotiation" value="true"/>|' \
  "$D/internal.xml"

# Insert the WebRTC-specific parameters immediately after the profile's <settings> opening tag,
# so they sit with the rest of the settings rather than in an ad-hoc block at the end.
python3 - "$D/internal.xml" <<'PY'
import sys
path = sys.argv[1]
src = open(path).read()
insert = """
    <!-- Added by infra/verify/rebuild-profiles.sh -->
    <param name="wss-binding" value=":7443"/>
    <param name="tls-cert-dir" value="$${tls_dir}"/>
    <param name="tls-version" value="tlsv1.2,tlsv1.3"/>
    <param name="tls-verify-policy" value="none"/>
    <param name="apply-candidate-acl" value="rfc1918.auto,wan.auto"/>
    <param name="force-register-domain" value="$${softphone_domain}"/>
    <param name="force-subscription-domain" value="$${softphone_domain}"/>
    <param name="force-register-db-domain" value="$${softphone_domain}"/>
    <param name="enable-timer" value="true"/>
    <param name="session-timeout" value="$${session_timeout_sec}"/>
    <param name="rtp-timeout-sec" value="$${rtp_timeout_sec}"/>
    <param name="rtp-hold-timeout-sec" value="$${rtp_hold_timeout_sec}"/>
    <param name="dtmf-type" value="rfc2833"/>
"""
marker = "<settings>"
i = src.find(marker)
if i < 0:
    sys.exit("no <settings> block in the vanilla internal profile")
src = src[: i + len(marker)] + "\n" + insert + src[i + len(marker):]
open(path, "w").write(src)
print("  internal.xml: vanilla + 13 webRTC-specific parameters")
PY

echo
echo "===== 3. build external.xml from vanilla ====="
cp "$SRC/external.xml" "$D/external.xml"
sed -i \
  -e 's|<param name="context" value="public"/>|<param name="context" value="softphone-carrier"/>|' \
  -e 's|<param name="ext-rtp-ip" value="autonat"/>|<param name="ext-rtp-ip" value="$${public_ip}"/>|' \
  -e 's|<param name="ext-sip-ip" value="autonat"/>|<param name="ext-sip-ip" value="$${public_ip}"/>|' \
  -e 's|<param name="apply-inbound-acl" value="domains"/>|<param name="apply-inbound-acl" value="trusted-carriers"/>|' \
  -e 's|<param name="inbound-codec-prefs" value="[^"]*"/>|<param name="inbound-codec-prefs" value="PCMU"/>|' \
  -e 's|<param name="outbound-codec-prefs" value="[^"]*"/>|<param name="outbound-codec-prefs" value="PCMU"/>|' \
  "$D/external.xml"

echo "  external.xml built; unedited gateway blocks removed:"
python3 - "$D/external.xml" <<'PY'
import re, sys
path = sys.argv[1]
src = open(path).read()
# The vanilla external profile ships commented-out carrier gateways; drop the whole
# <gateways> block so our own gateway definition is the only one.
src = re.sub(r"\s*<gateways>.*?</gateways>", "", src, flags=re.S)
gateway = """
      <gateways>
        <gateway name="bulkvs">
          <param name="proxy" value="$${carrier_sip_domain}"/>
          <param name="register" value="false"/>
          <param name="port" value="$${carrier_sip_port}"/>
          <param name="transport" value="$${carrier_sip_transport}"/>
          <param name="realm" value="$${carrier_sip_domain}"/>
          <param name="caller-id-in-from" value="true"/>
          <param name="extension" value="auto_to_user"/>
          <param name="retry-seconds" value="30"/>
          <param name="ping" value="30"/>
        </gateway>
      </gateways>
"""
i = src.rfind("</profile>")
src = src[:i] + gateway + src[i:]
open(path, "w").write(src)
print("    one gateway defined: bulkvs (IP-authenticated, register=false)")
PY

echo
echo "===== 4. XML validity ====="
python3 - <<'PY'
import glob, sys
import xml.etree.ElementTree as ET
bad = 0
for f in sorted(glob.glob('/opt/softphone/infra/freeswitch/conf/**/*.xml', recursive=True)):
    try:
        ET.parse(f)
    except Exception as e:
        print(f"  INVALID {f}: {e}"); bad = 1
print("  all config XML parses" if not bad else "  FAILURES")
sys.exit(bad)
PY

echo
echo "===== 5. restart and check ====="
cd /opt/softphone/infra/compose && docker compose restart freeswitch >/dev/null 2>&1
sleep 50
docker exec softphone-freeswitch sh -c 'fs_cli -p "$FREESWITCH_ESL_PASSWORD" -x "sofia status" 2>&1' | head -8
echo "--- listeners ---"
ss -lntu | grep -E '7443|5060|5070' || echo "  NONE"
echo "--- health ---"
docker inspect --format '{{.State.Health.Status}}' softphone-freeswitch
