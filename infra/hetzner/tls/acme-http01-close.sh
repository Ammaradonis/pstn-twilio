#!/bin/sh
# certbot --post-hook. Removes the temporary TCP 80 rule added by acme-http01-open.sh.
# Runs after every renewal attempt, successful or not.
set -eu
TAG=acme-http01
for handle in $(nft -a list chain inet softphone input |
  sed -n "s/.*comment \"$TAG\" # handle \([0-9][0-9]*\)$/\1/p"); do
  nft delete rule inet softphone input handle "$handle"
done
