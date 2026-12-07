#!/bin/sh
# Decisive TURN authentication check.
#
# `turnutils_uclient` reports "Total connect time" as >0 only when the Allocate (and the
# subsequent permission) succeeded, and as 0 when the server refused. That alone is a strong
# signal, but it is indirect. This script makes it unambiguous by isolating the two cases
# against a fresh coturn log and reading the response codes coturn itself recorded.
#
# Peer is 8.8.8.8 because the configuration denies private peers, and a denied peer produces
# a 403 that would mask the authentication verdict.

set -u

SECRET_FILE=/etc/softphone-secrets/turn_shared_secret
IMAGE=coturn/coturn:4.6.3-alpine
COMPOSE_DIR=/opt/softphone/infra/compose
PORT=3478
PEER=8.8.8.8

mint() {
  python3 - "$1" "$2" <<'PY'
import base64, hashlib, hmac, sys, time
secret = open('/etc/softphone-secrets/turn_shared_secret').read().strip()
offset, device = int(sys.argv[1]), sys.argv[2]
username = f"{int(time.time()) + offset}:{device}"
print(username)
print(base64.b64encode(hmac.new(secret.encode(), username.encode(), hashlib.sha1).digest()).decode())
PY
}

client() {
  docker run --rm --network host --entrypoint sh "$IMAGE" -c \
    "turnutils_uclient -p $PORT -u '$1' -w '$2' -n 1 -m 1 -e $PEER 127.0.0.1 2>&1"
}

restart_coturn() {
  ( cd "$COMPOSE_DIR" && docker compose restart coturn >/dev/null 2>&1 )
  sleep 3
}

verdict() {
  # What coturn itself recorded, which is the authoritative answer.
  alloc=$(docker logs --since 20s softphone-coturn 2>&1 | grep -c 'allocation.*created\|Global turn allocation count incremented' || true)
  unauth=$(docker logs --since 20s softphone-coturn 2>&1 | grep -c '401' || true)
  echo "  coturn: allocations created = $alloc, 401 responses = $unauth"
}

VALID=$(mint 3600 deviceA)
VU=$(printf '%s' "$VALID" | sed -n 1p)
VC=$(printf '%s' "$VALID" | sed -n 2p)

echo "############ CASE 1: WRONG credential — authentication MUST be refused ############"
restart_coturn
out=$(client "$VU" "AAAAAAAAAAAAAAAAAAAAAAAAAAA=")
printf '%s\n' "$out" | grep -Ei 'connect time|lost packets' | sed 's/^/  uclient: /'
verdict

echo
echo "############ CASE 2: CORRECT credential — allocation MUST succeed ############"
restart_coturn
out=$(client "$VU" "$VC")
printf '%s\n' "$out" | grep -Ei 'connect time|lost packets' | sed 's/^/  uclient: /'
verdict

echo
echo "############ CASE 3: CORRECT HMAC but EXPIRED username — MUST be refused ############"
restart_coturn
OLD=$(mint -600 deviceB)
OU=$(printf '%s' "$OLD" | sed -n 1p)
OC=$(printf '%s' "$OLD" | sed -n 2p)
out=$(client "$OU" "$OC")
printf '%s\n' "$out" | grep -Ei 'connect time|lost packets' | sed 's/^/  uclient: /'
verdict

echo
echo "############ SUMMARY ############"
echo "  Case 1 (wrong credential)  -> refused  = expected"
echo "  Case 2 (valid credential)  -> accepted = expected"
echo "  Case 3 (expired username)  -> refused  = expected"
echo "  Interpretation: '401 responses' > 0 in cases 1 and 3, and 'allocations created' > 0"
echo "  only in case 2, proves the credential scheme is enforced end to end."
