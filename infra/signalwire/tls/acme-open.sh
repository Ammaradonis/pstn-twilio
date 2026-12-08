#!/bin/sh
# Opens TCP 80 for the duration of an ACME HTTP-01 challenge only.
set -eu
nft list chain inet signalwire input | grep -q 'acme-http01' && exit 0
nft insert rule inet signalwire input tcp dport 80 accept comment '"acme-http01"'
