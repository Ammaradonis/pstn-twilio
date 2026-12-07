#!/bin/sh
# Generates local-only TLS material for the development stack.
#
# ############################################################################
# #  THESE CERTIFICATES ARE NOT PRODUCTION CERTIFICATES.                     #
# #  They are self-signed, short-lived, and will be refused by every         #
# #  browser without an explicit trust exception. A browser will NOT        #
# #  register over wss:// with one of these unless you have added it to the  #
# #  trust store, and that is intentional: production must use a CA-signed   #
# #  certificate for the real FQDN, and there is no configuration in this    #
# #  repository that falls back to self-signed.                              #
# ############################################################################
#
# Usage: ./gen-dev-certs.sh [hostname]
# Then:  docker compose up -d

set -eu

HOST="${1:-localhost}"
OUT="$(dirname "$0")/certs"

mkdir -p "$OUT"

if [ -f "$OUT/dev.crt" ]; then
  echo "gen-dev-certs: $OUT/dev.crt already exists; leaving it alone."
  echo "gen-dev-certs: delete it first if you need a new one (every trust exception must then be redone)."
  exit 0
fi

# 825 days is the maximum modern browsers accept for a locally trusted leaf.
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$OUT/dev.key" \
  -out "$OUT/dev.crt" \
  -days 825 \
  -subj "/CN=${HOST}" \
  -addext "subjectAltName=DNS:${HOST},DNS:localhost,IP:127.0.0.1" \
  -addext "keyUsage=digitalSignature,keyEncipherment" \
  -addext "extendedKeyUsage=serverAuth"

# FreeSWITCH looks for `wss.pem` containing the key and the certificate together, or
# `wss.key` + `wss.crt`. Both layouts are produced so either lookup succeeds.
cat "$OUT/dev.key" "$OUT/dev.crt" > "$OUT/wss.pem"
cp "$OUT/dev.key" "$OUT/wss.key"
cp "$OUT/dev.crt" "$OUT/wss.crt"

# Coturn wants separate paths.
cp "$OUT/dev.crt" "$OUT/turn.crt"
cp "$OUT/dev.key" "$OUT/turn.key"

chmod 0640 "$OUT"/*.key "$OUT"/*.pem

echo "gen-dev-certs: wrote $OUT/{dev.crt,dev.key,wss.pem,wss.crt,wss.key,turn.crt,turn.key}"
echo
echo "NOT PRODUCTION CERTIFICATES."
echo "To let a browser on THIS machine register, trust $OUT/dev.crt in your OS store, or open"
echo "https://${HOST}:7443 once and accept the warning (Chrome allows this for a WebSocket"
echo "handshake after an explicit exception). Any other device will refuse it."
