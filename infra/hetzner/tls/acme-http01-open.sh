#!/bin/sh
# certbot --pre-hook. Admits TCP 80 only while certbot's standalone HTTP-01 server runs.
# The rule carries a comment so acme-http01-close.sh can remove exactly this rule.
# Port 80 is otherwise closed (policy drop in `table inet softphone`).
set -eu
TAG=acme-http01
if ! nft -a list chain inet softphone input | grep -q "comment \"$TAG\""; then
  nft add rule inet softphone input tcp dport 80 accept comment "\"$TAG\""
fi
