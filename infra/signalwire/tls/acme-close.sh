#!/bin/sh
# Removes the temporary port-80 rule. Safe to run when it is already gone.
set -eu
for handle in $(nft -a list chain inet signalwire input | awk '/acme-http01/ {print $NF}'); do
  nft delete rule inet signalwire input handle "$handle"
done
