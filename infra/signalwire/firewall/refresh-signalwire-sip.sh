#!/bin/sh
# Fills the nftables set `inet signalwire signalwire_sip4` with SignalWire's signalling
# addresses, the only sources allowed to the gateway's TLS Contact port (5093).
#
# SignalWire publishes no static IP list. Its firewall guide says to resolve
# sip.signalwire.com, relay.signalwire.com and firewall.signalwire.com periodically; the
# space's own SIP domain (each gateway's realm) is added too. Run by
# signalwire-sip-allow.timer (every 15 min) and after every nftables (re)load.
#
# Fail-safe: if nothing resolves, the set is left as it is. Prints counts, never secrets.
set -eu

GW_DIR="${SIGNALWIRE_GATEWAY_DIR:-/opt/pstn-signalwire/freeswitch/conf/gateways}"
NAMES="sip.signalwire.com relay.signalwire.com firewall.signalwire.com"

for f in "$GW_DIR"/*.xml; do
  [ -f "$f" ] || continue
  realm=$(sed -n 's/.*name="realm" value="\([^"]*\)".*/\1/p' "$f" | head -n 1)
  case "$realm" in
    *.signalwire.com) NAMES="$NAMES $realm" ;;
  esac
done

ips=$(for name in $NAMES; do getent ahostsv4 "$name" || true; done \
  | awk '{print $1}' | grep -E '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' | sort -u)

if [ -z "$ips" ]; then
  echo "refresh-signalwire-sip: nothing resolved; set left unchanged" >&2
  exit 0
fi

count=$(printf '%s\n' "$ips" | wc -l)
elements=$(printf '%s\n' "$ips" | paste -sd, -)

# One transaction: the set is never observed half-filled.
nft -f - <<NFT
flush set inet signalwire signalwire_sip4
add element inet signalwire signalwire_sip4 { $elements }
NFT

echo "refresh-signalwire-sip: $count SignalWire addresses may reach tcp/5093"
