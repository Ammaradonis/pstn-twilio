#!/bin/sh
# Renders the Coturn development configuration from the committed template.
#
# The template (infra/coturn/turnserver.conf) contains `__PLACEHOLDER__` tokens so no
# secret is ever committed. This script substitutes them from the environment or the
# compose `.env`, and refuses to write a config with an unsubstituted token — because a
# Coturn that starts with `static-auth-secret=__TURN_SHARED_SECRET__` accepts no
# allocations at all, and the failure looks like "TURN is broken" rather than
# "you did not run the generator".
#
# Usage: ./gen-dev-config.sh
# Then:  docker compose up -d

set -eu

HERE="$(cd "$(dirname "$0")" && pwd)"
TEMPLATE="$HERE/../coturn/turnserver.conf"
OUT="$HERE/coturn.generated.conf"

# Load .env if present, without exporting comments.
if [ -f "$HERE/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$HERE/.env"
  set +a
fi

PUBLIC_IP="${SOFTPHONE_PUBLIC_IP:-127.0.0.1}"
SECRET="${COTURN_SHARED_SECRET:-}"

if [ -z "$SECRET" ]; then
  # Derive a stable local secret so repeated generators do not invalidate credentials
  # mid-test. It is unpredictable, local-only, and never leaves this directory.
  SECRET_FILE="$HERE/.coturn-dev-secret"
  if [ ! -f "$SECRET_FILE" ]; then
    openssl rand -base64 48 > "$SECRET_FILE"
    chmod 0600 "$SECRET_FILE"
    echo "gen-dev-config: generated a local TURN secret in $SECRET_FILE"
  fi
  SECRET="$(cat "$SECRET_FILE")"
fi

sed \
  -e "s|__PUBLIC_IP__|${PUBLIC_IP}|g" \
  -e "s|__PRIVATE_IP__|${PUBLIC_IP}|g" \
  -e "s|__TURN_SHARED_SECRET__|${SECRET}|g" \
  -e "s|__TURN_REALM__|softphone.internal|g" \
  -e "s|__TLS_CERT_PATH__|/etc/coturn/tls/turn.crt|g" \
  -e "s|__TLS_KEY_PATH__|/etc/coturn/tls/turn.key|g" \
  "$TEMPLATE" > "$OUT"

if grep -q '__[A-Z_]*__' "$OUT"; then
  echo "gen-dev-config: the generated config still contains a placeholder:" >&2
  grep -o '__[A-Z_]*__' "$OUT" | sort -u >&2
  exit 1
fi

chmod 0640 "$OUT"
echo "gen-dev-config: wrote $OUT (public IP ${PUBLIC_IP})"
echo "gen-dev-config: the API must have COTURN_SHARED_SECRET set to the same value."
