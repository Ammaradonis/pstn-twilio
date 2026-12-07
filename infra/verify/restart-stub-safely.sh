#!/bin/sh
# Restart the directory stub so that the SIP password is NEVER written to a file.
#
# The stub prints the SIP password once to stdout so an operator can type it into a SIP client.
# Redirecting stdout to a log file therefore persists a credential, which is exactly what must
# not happen on a host that holds real secrets. Stdout goes to /dev/null here; stderr (lookup
# decisions, no credentials) goes to a 0600 log.

set -u

pkill -f xml-curl-stub.py 2>/dev/null || true
sleep 1

# Remove any log that captured the password during the earlier run.
rm -f /var/log/softphone/xml-curl-stub.log

PASSWORD=$(cat /root/.softphone-stub-password)
umask 077
: > /var/log/softphone/xml-curl-lookups.log
chmod 0600 /var/log/softphone/xml-curl-lookups.log

cd /opt/softphone/infra/verify || exit 1
nohup python3 xml-curl-stub.py --bind 127.0.0.1 --port 3999 --password "$PASSWORD" \
  > /dev/null 2> /var/log/softphone/xml-curl-lookups.log &
sleep 2

echo "stub pid      : $(pgrep -f xml-curl-stub.py | head -1)"
echo "listener 3999 : $(ss -lnt | grep -c ':3999')"
echo "password on disk anywhere in /var/log? $(grep -rl "$PASSWORD" /var/log 2>/dev/null | wc -l) file(s)"

echo
echo "=== the stub must parse a form-encoded POST body ==="
curl -s -u "softphone:$PASSWORD" -X POST \
  --data "section=directory&action=sip_auth&user=sp_AAAAAAAAAAAAAAAA&domain=softphone.internal" \
  http://127.0.0.1:3999/api/softphone/directory > /tmp/stub-resp.xml 2>/dev/null
echo "a1-hash lines returned: $(grep -c 'a1-hash' /tmp/stub-resp.xml)"
grep -o '<user id="[^"]*"' /tmp/stub-resp.xml | head -1

echo
echo "=== the stub must reject a wrong password ==="
curl -s -o /dev/null -w '  http status with wrong password: %{http_code}\n' \
  -u "softphone:wrong-password" -X POST --data "user=sp_AAAAAAAAAAAAAAAA" \
  http://127.0.0.1:3999/api/softphone/directory

echo
echo "=== lookup log (no credentials) ==="
tail -5 /var/log/softphone/xml-curl-lookups.log
