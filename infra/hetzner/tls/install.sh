#!/bin/sh
# One-time setup of the trusted WSS certificate on the softphone host. Run as root from
# /opt/softphone/infra/hetzner/tls after copying this directory there.
#
# Prerequisites:
#   - a DNS-only (not proxied) A record sip.bestsoftphone.site -> the server's public IP;
#   - `table inet softphone` loaded (the hooks open TCP 80 only during HTTP-01).
#
# Renewal: certbot.timer (installed by the certbot package, twice daily) renews when 30
# days remain, re-running the pre/post/deploy hooks saved in the renewal config.
# No email is registered with Let's Encrypt.
set -eu
NAME=sip.bestsoftphone.site
HERE="$(dirname "$(readlink -f "$0")")"

command -v certbot >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -q certbot
chmod 0755 "$HERE"/*.sh

install -m 0644 "$HERE/softphone-wss-cert-check.service" /etc/systemd/system/
install -m 0644 "$HERE/softphone-wss-cert-check.timer" /etc/systemd/system/
systemctl daemon-reload

certbot certonly --standalone --non-interactive --agree-tos --register-unsafely-without-email \
  --key-type ecdsa -d "$NAME" \
  --pre-hook "$HERE/acme-http01-open.sh" \
  --post-hook "$HERE/acme-http01-close.sh" \
  --deploy-hook "$HERE/deploy-wss-cert.sh"

systemctl enable --now softphone-wss-cert-check.timer
systemctl enable --now certbot.timer
