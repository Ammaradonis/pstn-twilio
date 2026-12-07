#!/bin/sh
# certbot --deploy-hook. Installs a newly issued or renewed Let's Encrypt certificate as
# FreeSWITCH's WSS certificate, then lets wss-cert-check.sh load it.
#
# sofia-sip's WSS transport loads its certificate from $${tls_dir}, which the compose file
# mounts read-only from CERT_DIR. It prefers `wss.crt` + `wss.key` when they exist and
# falls back to `wss.pem` (certificate, intermediate chain, then private key) otherwise,
# taking the chain from `wss.pem` either way. All three are therefore written from the
# same certificate; a stale `wss.crt`/`wss.key` would silently win over a new `wss.pem`.
# The container runs as uid 10001, so the files are owned by that uid, and the key-bearing
# files are not world-readable.
set -eu
NAME=sip.bestsoftphone.site
LIVE="${RENEWED_LINEAGE:-/etc/letsencrypt/live/$NAME}"
CERT_DIR=/opt/softphone/infra/compose/certs
BACKUP_DIR="$CERT_DIR/selfsigned-backup"
FS_UID=10001
HERE="$(dirname "$(readlink -f "$0")")"

umask 077
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

cat "$LIVE/fullchain.pem" "$LIVE/privkey.pem" >"$tmp/wss.pem"
# Refuse to install a file whose key does not match its certificate.
cert_pub="$(openssl x509 -in "$tmp/wss.pem" -noout -pubkey)"
key_pub="$(openssl pkey -in "$tmp/wss.pem" -pubout)"
[ "$cert_pub" = "$key_pub" ] || { echo "certificate and key do not match" >&2; exit 1; }

# Keep the original self-signed files once, so a rollback is one copy away.
mkdir -p "$BACKUP_DIR"
for f in wss.pem wss.crt wss.key; do
  if [ ! -e "$BACKUP_DIR/$f" ] && [ -e "$CERT_DIR/$f" ]; then
    cp -p "$CERT_DIR/$f" "$BACKUP_DIR/$f"
  fi
done

cp "$LIVE/fullchain.pem" "$tmp/wss.crt"
cp "$LIVE/privkey.pem" "$tmp/wss.key"
install -o "$FS_UID" -g "$FS_UID" -m 0640 "$tmp/wss.pem" "$CERT_DIR/.wss.pem.new"
install -o "$FS_UID" -g "$FS_UID" -m 0644 "$tmp/wss.crt" "$CERT_DIR/.wss.crt.new"
install -o "$FS_UID" -g "$FS_UID" -m 0640 "$tmp/wss.key" "$CERT_DIR/.wss.key.new"
mv -f "$CERT_DIR/.wss.key.new" "$CERT_DIR/wss.key"
mv -f "$CERT_DIR/.wss.crt.new" "$CERT_DIR/wss.crt"
mv -f "$CERT_DIR/.wss.pem.new" "$CERT_DIR/wss.pem"
logger -t softphone-wss-cert -p user.notice -- "installed certificate for $NAME into $CERT_DIR (wss.pem, wss.crt, wss.key)"

# Load it now if no call is up; otherwise the hourly timer retries.
"$HERE/wss-cert-check.sh" || true
