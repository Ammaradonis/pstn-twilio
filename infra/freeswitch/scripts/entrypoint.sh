#!/bin/sh
# Entry point for the FreeSWITCH container.
#
# Its real job is to render the *preprocessor* variables FreeSWITCH needs, before the
# switch reads its configuration. `$${...}` are expanded while the configuration tree is
# parsed, so the values must arrive as `<X-PRE-PROCESS cmd="set" .../>` directives — a
# `<configuration><settings>` block is far too late and leaves the literal `$${public_ip}`
# in SDP and in the SIP Contact header.
#
# It also refuses to start when a required value is missing. A media server that comes up
# advertising an empty public address, or accepting ESL connections with an empty password,
# is worse than one that does not come up at all: it fails quietly on every call.

set -eu

require() {
  name="$1"
  eval "value=\${$name:-}"
  if [ -z "$value" ]; then
    echo "freeswitch-entrypoint: $name is required and is not set. Refusing to start." >&2
    exit 1
  fi
}

# The address advertised in SDP and Contact. Without it the carrier (and the browser) is
# told to send media to an unreachable address and every call is silent or one-way.
require SOFTPHONE_PUBLIC_IP
# The Event Socket password. Vanilla FreeSWITCH defaults this to ClueCon.
require FREESWITCH_ESL_PASSWORD
# The xml_curl binding's credential, so SIP registration can be authenticated.
require FREESWITCH_XML_CURL_SECRET
# Where the directory lookup is served from.
require SOFTPHONE_API_URL

if [ "${#FREESWITCH_ESL_PASSWORD}" -lt 16 ]; then
  echo "freeswitch-entrypoint: FREESWITCH_ESL_PASSWORD must be at least 16 characters." >&2
  exit 1
fi

CONF_DIR="${FS_CONF_DIR:-/etc/freeswitch}"
TARGET="$CONF_DIR/vars_generated.xml"

# Carrier ACL entries. An unset entry becomes an address that can never match, so the
# carrier profile fails *closed*: an unauthenticated profile with a permissive ACL is free
# international dialling.
#
# The placeholder is 192.0.2.1/32 — TEST-NET-1 (RFC 5737), an address reserved for
# documentation that is never routed — rather than a made-up name like `deny.invalid`.
# FreeSWITCH's ACL parser rejects a non-CIDR and logs
#   [ERR] switch_utils.c: Error Adding deny.invalid (allow) [] to list trusted-carriers
# for every entry, four times, on every start. The list still ends up empty and therefore
# deny-all, so the behaviour was right, but four errors on every boot is how a real error
# gets missed.
: "${CARRIER_IP_1:=192.0.2.1/32}"
: "${CARRIER_IP_2:=192.0.2.2/32}"
: "${CARRIER_IP_3:=192.0.2.3/32}"
: "${CARRIER_IP_4:=192.0.2.4/32}"

# Reject anything that is not a plain address or CIDR, so a stray quote cannot break the
# XML — this file is generated from the environment and is parsed by the switch.
for candidate in "$CARRIER_IP_1" "$CARRIER_IP_2" "$CARRIER_IP_3" "$CARRIER_IP_4"; do
  if ! printf '%s' "$candidate" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?$'; then
    echo "freeswitch-entrypoint: CARRIER_IP_* contains an invalid value; refusing to start." >&2
    exit 1
  fi
done

case "$SOFTPHONE_PUBLIC_IP" in
  *[!0-9.]*)
    echo "freeswitch-entrypoint: SOFTPHONE_PUBLIC_IP must be an IPv4 address (got a non-numeric value)." >&2
    exit 1
    ;;
esac

# ---------------------------------------------------------------------------
# VoIP.ms + Telnyx gateways.
#
# Both are OPTIONAL. An unconfigured provider must not stop FreeSWITCH from starting,
# because that would take the existing BulkVS and browser-calling platform down with
# it. Instead:
#
#   * no credentials  -> `register=false`, so FreeSWITCH never retries a trunk it
#                        cannot authenticate (a retry storm is how a carrier starts
#                        rate-limiting an account);
#   * no ACL entries  -> the generated CIDR is TEST-NET-1, so the profile denies
#                        every inbound INVITE and fails closed.
#
# Everything is validated before it reaches the XML: the config tree is parsed by the
# switch, so a stray quote in an environment variable is a startup failure at best.
# ---------------------------------------------------------------------------
: "${VOIPMS_SIP_PORT:=5062}"
: "${TELNYX_SIP_PORT:=5064}"
: "${VOIPMS_SIP_USERNAME:=}"
: "${VOIPMS_SIP_PASSWORD:=}"
: "${VOIPMS_SIP_POP:=voip.ms}"
: "${TELNYX_SIP_USERNAME:=}"
: "${TELNYX_SIP_PASSWORD:=}"
: "${TELNYX_SIP_PROXY:=sip.telnyx.com}"

# ACL entries. Same defaulting rule as the BulkVS list above.
: "${VOIPMS_IP_1:=192.0.2.11/32}"
: "${VOIPMS_IP_2:=192.0.2.12/32}"
: "${VOIPMS_IP_3:=192.0.2.13/32}"
: "${VOIPMS_IP_4:=192.0.2.14/32}"
: "${TELNYX_IP_1:=192.0.2.21/32}"
: "${TELNYX_IP_2:=192.0.2.22/32}"
: "${TELNYX_IP_3:=192.0.2.23/32}"
: "${TELNYX_IP_4:=192.0.2.24/32}"

for candidate in "$VOIPMS_IP_1" "$VOIPMS_IP_2" "$VOIPMS_IP_3" "$VOIPMS_IP_4" \
                 "$TELNYX_IP_1" "$TELNYX_IP_2" "$TELNYX_IP_3" "$TELNYX_IP_4"; do
  if ! printf '%s' "$candidate" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?$'; then
    echo "freeswitch-entrypoint: VOIPMS_IP_* / TELNYX_IP_* contains an invalid value; refusing to start." >&2
    exit 1
  fi
done

for candidate in "$VOIPMS_SIP_POP" "$TELNYX_SIP_PROXY"; do
  if ! printf '%s' "$candidate" | grep -Eq '^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'; then
    echo "freeswitch-entrypoint: a SIP POP/proxy value is not a hostname; refusing to start." >&2
    exit 1
  fi
done

# SIP credentials reach an XML attribute, so restrict them to a safe alphabet. This is
# deliberately stricter than the providers require: no quote, angle bracket, space or
# dollar sign can appear, which removes XML injection and FreeSWITCH expansion in one
# rule. A password outside this set must be changed, not escaped.
for candidate in "$VOIPMS_SIP_USERNAME" "$VOIPMS_SIP_PASSWORD" "$TELNYX_SIP_USERNAME" "$TELNYX_SIP_PASSWORD"; do
  if [ -n "$candidate" ] && ! printf '%s' "$candidate" | grep -Eq '^[A-Za-z0-9._:@/+=,-]{1,128}$'; then
    echo "freeswitch-entrypoint: a SIP credential contains unsupported characters; refusing to start." >&2
    exit 1
  fi
done

voipms_register=false
if [ -n "$VOIPMS_SIP_USERNAME" ] && [ -n "$VOIPMS_SIP_PASSWORD" ]; then
  voipms_register=true
fi
telnyx_register=false
if [ -n "$TELNYX_SIP_USERNAME" ] && [ -n "$TELNYX_SIP_PASSWORD" ]; then
  telnyx_register=true
fi

umask 027
cat > "$TARGET.tmp" <<EOF
<include>
  <!-- Generated at container start by scripts/entrypoint.sh. Do not edit. -->
  <X-PRE-PROCESS cmd="set" data="public_ip=${SOFTPHONE_PUBLIC_IP}"/>
  <X-PRE-PROCESS cmd="set" data="esl_password=${FREESWITCH_ESL_PASSWORD}"/>
  <X-PRE-PROCESS cmd="set" data="xml_curl_secret=${FREESWITCH_XML_CURL_SECRET}"/>
  <X-PRE-PROCESS cmd="set" data="softphone_api_url=${SOFTPHONE_API_URL}"/>
  <X-PRE-PROCESS cmd="set" data="carrier_ip_1=${CARRIER_IP_1}"/>
  <X-PRE-PROCESS cmd="set" data="carrier_ip_2=${CARRIER_IP_2}"/>
  <X-PRE-PROCESS cmd="set" data="carrier_ip_3=${CARRIER_IP_3}"/>
  <X-PRE-PROCESS cmd="set" data="carrier_ip_4=${CARRIER_IP_4}"/>
  <X-PRE-PROCESS cmd="set" data="voipms_sip_port=${VOIPMS_SIP_PORT}"/>
  <X-PRE-PROCESS cmd="set" data="telnyx_sip_port=${TELNYX_SIP_PORT}"/>
  <X-PRE-PROCESS cmd="set" data="voipms_sip_pop=${VOIPMS_SIP_POP}"/>
  <X-PRE-PROCESS cmd="set" data="telnyx_sip_proxy=${TELNYX_SIP_PROXY}"/>
  <X-PRE-PROCESS cmd="set" data="voipms_gateway_username=${VOIPMS_SIP_USERNAME}"/>
  <X-PRE-PROCESS cmd="set" data="voipms_gateway_password=${VOIPMS_SIP_PASSWORD}"/>
  <X-PRE-PROCESS cmd="set" data="voipms_gateway_register=${voipms_register}"/>
  <X-PRE-PROCESS cmd="set" data="telnyx_gateway_username=${TELNYX_SIP_USERNAME}"/>
  <X-PRE-PROCESS cmd="set" data="telnyx_gateway_password=${TELNYX_SIP_PASSWORD}"/>
  <X-PRE-PROCESS cmd="set" data="telnyx_gateway_register=${telnyx_register}"/>
  <X-PRE-PROCESS cmd="set" data="voipms_ip_1=${VOIPMS_IP_1}"/>
  <X-PRE-PROCESS cmd="set" data="voipms_ip_2=${VOIPMS_IP_2}"/>
  <X-PRE-PROCESS cmd="set" data="voipms_ip_3=${VOIPMS_IP_3}"/>
  <X-PRE-PROCESS cmd="set" data="voipms_ip_4=${VOIPMS_IP_4}"/>
  <X-PRE-PROCESS cmd="set" data="telnyx_ip_1=${TELNYX_IP_1}"/>
  <X-PRE-PROCESS cmd="set" data="telnyx_ip_2=${TELNYX_IP_2}"/>
  <X-PRE-PROCESS cmd="set" data="telnyx_ip_3=${TELNYX_IP_3}"/>
  <X-PRE-PROCESS cmd="set" data="telnyx_ip_4=${TELNYX_IP_4}"/>
</include>
EOF
mv "$TARGET.tmp" "$TARGET"

# The switch runs as `freeswitch` after it drops privileges, so the file must be readable by
# that user — but by nobody else, because it carries the Event Socket password.
if chown root:freeswitch "$TARGET" 2>/dev/null; then :; else chown root:root "$TARGET"; fi
chmod 0640 "$TARGET"

# The spool must exist before the first call, or the first recording is silently lost.
SPOOL="${FS_SPOOL_DIR:-/var/lib/freeswitch/spool/recordings}"
mkdir -p "$SPOOL"
chown -R freeswitch:freeswitch /var/lib/freeswitch 2>/dev/null || true

# A stale lock from an unclean stop prevents startup; the volume is ours, so clear it.
rm -f /var/lib/freeswitch/db/*.lock 2>/dev/null || true

echo "freeswitch-entrypoint: starting FreeSWITCH"
echo "freeswitch-entrypoint:   public address advertised : ${SOFTPHONE_PUBLIC_IP}"
echo "freeswitch-entrypoint:   carrier ACL entries       : $(printf '%s' "$CARRIER_IP_1 $CARRIER_IP_2 $CARRIER_IP_3 $CARRIER_IP_4" | grep -o 'deny.invalid' | wc -l) empty of 4"
echo "freeswitch-entrypoint:   xml_curl target           : $(printf '%s' "$SOFTPHONE_API_URL" | sed 's|//.*@|//***@|')"

exec /usr/local/freeswitch/bin/freeswitch "$@"
