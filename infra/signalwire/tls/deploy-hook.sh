#!/bin/sh
# certbot deploy hook: installs the renewed certificate for FreeSWITCH (wss.pem) and coturn.
# FreeSWITCH reads wss.pem only when the browser profile starts, so the swap is applied by
# reload-when-idle.sh (never under a live call).
set -eu
LIVE=/etc/letsencrypt/live/pstn-signalwire
FS=/opt/pstn-signalwire/tls/freeswitch
TURN=/opt/pstn-signalwire/tls/coturn
mkdir -p "$FS" "$TURN"
umask 027
cat "$LIVE/fullchain.pem" "$LIVE/privkey.pem" > "$FS/wss.pem.tmp"
chown root:10001 "$FS/wss.pem.tmp" && chmod 0640 "$FS/wss.pem.tmp" && mv "$FS/wss.pem.tmp" "$FS/wss.pem"
# Same certificate for sofia's TLS transport (carrier profile).
cp -p "$FS/wss.pem" "$FS/agent.pem.tmp" && mv "$FS/agent.pem.tmp" "$FS/agent.pem"
install -m 0644 "$LIVE/fullchain.pem" "$TURN/fullchain.pem"
# coturn's container user must read the key; the host is single-purpose.
install -m 0644 "$LIVE/privkey.pem" "$TURN/privkey.pem"
docker restart signalwire-coturn >/dev/null 2>&1 || true
touch "$FS/.reload-pending"
echo "signalwire tls: certificate installed; FreeSWITCH reload pending until idle"
