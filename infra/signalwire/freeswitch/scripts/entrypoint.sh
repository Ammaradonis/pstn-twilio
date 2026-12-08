#!/bin/sh
# Entry point for the SignalWire FreeSWITCH container.
#
# Renders vars_generated.xml (preprocessor variables must exist before the tree is parsed)
# and refuses to start on any missing or malformed value, any gateway file with a
# placeholder left in it, or a gateway name outside ^sw_[a-z0-9_]{1,40}$.
#
# Variable names are SIGNALWIRE_* only. This host never reads a SOFTPHONE_*, FREESWITCH_*,
# BULKVS_* or TWILIO_* value.

set -eu

fail() {
  echo "signalwire-fs-entrypoint: $*. Refusing to start." >&2
  exit 1
}

require() {
  eval "value=\${$1:-}"
  [ -n "$value" ] || fail "$1 is required and is not set"
}

require SIGNALWIRE_FS_PUBLIC_IP
require SIGNALWIRE_FS_ESL_PASSWORD
require SIGNALWIRE_FS_SHARED_SECRET
require SIGNALWIRE_API_URL
require SIGNALWIRE_SIP_DOMAIN

[ "${#SIGNALWIRE_FS_ESL_PASSWORD}" -ge 24 ] || fail "SIGNALWIRE_FS_ESL_PASSWORD must be at least 24 characters"
[ "${#SIGNALWIRE_FS_SHARED_SECRET}" -ge 32 ] || fail "SIGNALWIRE_FS_SHARED_SECRET must be at least 32 characters (the API rejects shorter)"

printf '%s' "$SIGNALWIRE_FS_PUBLIC_IP" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$' || fail "SIGNALWIRE_FS_PUBLIC_IP must be an IPv4 address"
printf '%s' "$SIGNALWIRE_API_URL" | grep -Eq '^https://[a-z0-9.-]+(:[0-9]+)?$' || fail "SIGNALWIRE_API_URL must be https://host with no path"
printf '%s' "$SIGNALWIRE_SIP_DOMAIN" | grep -Eq '^[a-z0-9.-]+$' || fail "SIGNALWIRE_SIP_DOMAIN must be a hostname"
# These values are written into XML attributes: refuse anything that could break out.
for v in "$SIGNALWIRE_FS_ESL_PASSWORD" "$SIGNALWIRE_FS_SHARED_SECRET"; do
  printf '%s' "$v" | grep -Eq '^[A-Za-z0-9_.~+/=-]+$' || fail "secrets may contain only [A-Za-z0-9_.~+/=-]"
done

CONF_DIR="${FS_CONF_DIR:-/etc/freeswitch}"

# Gateways: host-only files, one per caller ID.
gateway_count=0
for f in "$CONF_DIR"/gateways/*.xml; do
  [ -e "$f" ] || continue
  gateway_count=$((gateway_count + 1))
  if grep -q '__[A-Z_]*__' "$f"; then fail "$(basename "$f") still contains a __PLACEHOLDER__"; fi
  for name in $(grep -o '<gateway name="[^"]*"' "$f" | sed 's/.*name="//; s/"$//'); do
    printf '%s' "$name" | grep -Eq '^sw_[a-z0-9_]{1,40}$' || fail "gateway name '$name' in $(basename "$f") is not sw_[a-z0-9_]"
  done
  if grep -qi 'bulkvs' "$f"; then fail "$(basename "$f") mentions bulkvs; this host must never carry a BulkVS gateway"; fi
done

# TLS material: wss.pem (cert+key) for browsers, cafile.pem to verify SignalWire.
TLS_DIR="$CONF_DIR/tls"
[ -s "$TLS_DIR/wss.pem" ] || fail "$TLS_DIR/wss.pem is missing (see infra/signalwire/tls)"
# Sofia's TLS transport (the carrier profile) loads agent.pem from the same directory; it is
# the same certificate. tls/deploy-hook.sh writes it; this covers a host installed before that.
if [ ! -s "$TLS_DIR/agent.pem" ]; then
  cp -p "$TLS_DIR/wss.pem" "$TLS_DIR/agent.pem" || fail "cannot create $TLS_DIR/agent.pem"
fi
if [ ! -s "$TLS_DIR/cafile.pem" ]; then
  cp /etc/ssl/certs/ca-certificates.crt "$TLS_DIR/cafile.pem" 2>/dev/null || fail "cannot create $TLS_DIR/cafile.pem"
fi

TARGET="$CONF_DIR/vars_generated.xml"
umask 027
cat > "$TARGET.tmp" <<XML
<include>
  <!-- Generated at container start by signalwire-fs-entrypoint. Do not edit. -->
  <X-PRE-PROCESS cmd="set" data="public_ip=${SIGNALWIRE_FS_PUBLIC_IP}"/>
  <X-PRE-PROCESS cmd="set" data="esl_password=${SIGNALWIRE_FS_ESL_PASSWORD}"/>
  <X-PRE-PROCESS cmd="set" data="fs_shared_secret=${SIGNALWIRE_FS_SHARED_SECRET}"/>
  <X-PRE-PROCESS cmd="set" data="signalwire_api_url=${SIGNALWIRE_API_URL}"/>
  <X-PRE-PROCESS cmd="set" data="signalwire_domain=${SIGNALWIRE_SIP_DOMAIN}"/>
</include>
XML
mv "$TARGET.tmp" "$TARGET"
chown root:freeswitch "$TARGET" 2>/dev/null || true
chmod 0640 "$TARGET"

# `-certs` must exist: FreeSWITCH generates its DTLS-SRTP certificate there, and without it
# every browser call fails with INCOMPATIBLE_DESTINATION.
mkdir -p /var/lib/freeswitch/cdr-undelivered /var/lib/freeswitch/temp /var/lib/freeswitch/certs
chown -R freeswitch:freeswitch /var/lib/freeswitch 2>/dev/null || true
rm -f /var/lib/freeswitch/db/*.lock 2>/dev/null || true

# Never print a secret: only shapes.
echo "signalwire-fs-entrypoint: starting FreeSWITCH (SignalWire host)"
echo "signalwire-fs-entrypoint:   advertised address : ${SIGNALWIRE_FS_PUBLIC_IP}"
echo "signalwire-fs-entrypoint:   SIP domain         : ${SIGNALWIRE_SIP_DOMAIN}"
echo "signalwire-fs-entrypoint:   API                : ${SIGNALWIRE_API_URL}"
echo "signalwire-fs-entrypoint:   gateway files      : ${gateway_count}"
[ "$gateway_count" -gt 0 ] || echo "signalwire-fs-entrypoint:   (no gateway: registration and the echo test work; PSTN calls cannot)"

exec /usr/local/freeswitch/bin/freeswitch "$@"
