#!/bin/sh
# Issues the SignalWire host's certificate (one cert, two names) with Let's Encrypt HTTP-01.
# Requires the DNS A records to point at THIS host first (approval-gated DNS change).
# certbot stores the hooks, so certbot.timer renews with the same open/close/deploy steps.
set -eu
# usage: issue.sh [acme-account-email]   (no email: the ACME account has no contact address,
# so expiry mail is not sent; the hourly reload timer and the agent's cert-expiry report cover it)
EMAIL="${1:-}"
HERE="$(cd "$(dirname "$0")" && pwd)"
if [ -n "$EMAIL" ]; then CONTACT="-m $EMAIL"; else CONTACT="--register-unsafely-without-email"; fi
# shellcheck disable=SC2086
certbot certonly --standalone --non-interactive --agree-tos $CONTACT \
  --cert-name pstn-signalwire \
  -d sip-signalwire.bestsoftphone.site -d turn-signalwire.bestsoftphone.site \
  --pre-hook "$HERE/acme-open.sh" --post-hook "$HERE/acme-close.sh" \
  --deploy-hook "$HERE/deploy-hook.sh"
