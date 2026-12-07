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
