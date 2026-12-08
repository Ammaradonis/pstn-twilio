#!/bin/sh
# Renders the coturn config on the SignalWire host from signalwire.env. Run as root.
set -eu
ENV_FILE="${1:-/opt/pstn-signalwire/signalwire.env}"
OUT=/opt/pstn-signalwire/coturn/turnserver.conf
# shellcheck disable=SC1090
. "$ENV_FILE"
[ -n "${SIGNALWIRE_FS_PUBLIC_IP:-}" ] || { echo "SIGNALWIRE_FS_PUBLIC_IP unset" >&2; exit 1; }
[ "${#SIGNALWIRE_TURN_SECRET}" -ge 32 ] || { echo "SIGNALWIRE_TURN_SECRET must be >= 32 chars" >&2; exit 1; }
printf '%s' "$SIGNALWIRE_TURN_SECRET" | grep -Eq '^[A-Za-z0-9_.~+/=-]+$' || { echo "TURN secret has unsafe characters" >&2; exit 1; }
mkdir -p "$(dirname "$OUT")"
umask 077
sed -e "s|__PUBLIC_IP__|${SIGNALWIRE_FS_PUBLIC_IP}|" \
    -e "s|__TURN_SECRET__|${SIGNALWIRE_TURN_SECRET}|" \
    -e "s|__TURN_REALM__|turn-signalwire.bestsoftphone.site|" \
    "$(dirname "$0")/turnserver.conf.template" > "$OUT.tmp"
if grep -q '__[A-Z_]*__' "$OUT.tmp"; then rm -f "$OUT.tmp"; echo "placeholder left in coturn config" >&2; exit 1; fi
mv "$OUT.tmp" "$OUT"
chmod 0644 "$OUT"   # read by the coturn container user; contains the TURN secret, host is single-purpose
echo "rendered $OUT (secret not shown)"
