#!/bin/sh
# Verify the directory contract with the CORRECT Basic credential, then let FreeSWITCH do it.
#
# The Basic password is FREESWITCH_XML_CURL_SECRET, not the SIP password. They are two different
# secrets serving two different hops:
#
#   FreeSWITCH --(Basic: xml_curl_secret)--> directory endpoint  --(a1-hash)--> FreeSWITCH
#   browser    --(Digest: SIP password)---->  FreeSWITCH
#
# Using the SIP password as the Basic password fails with 401, which is correct behaviour and
# was a mistake in the test, not in the endpoint.

set -u
SECRET_FILE=/etc/softphone-secrets/xml_curl_secret
[ -r "$SECRET_FILE" ] || { echo "cannot read $SECRET_FILE"; exit 1; }
SECRET=$(cat "$SECRET_FILE")
SIP_PASSWORD=$(cat /root/.softphone-stub-password)

echo "############ 1. direct POST with the xml_curl secret ############"
curl -s -u "softphone:$SECRET" -X POST \
  --data "section=directory&action=sip_auth&user=sp_AAAAAAAAAAAAAAAA&domain=softphone.internal" \
  http://127.0.0.1:3999/api/softphone/directory > /tmp/stub-ok.xml
echo "  a1-hash lines: $(grep -c 'a1-hash' /tmp/stub-ok.xml)"
echo "  user element : $(grep -o '<user id=\"[^\"]*\"' /tmp/stub-ok.xml | head -1)"
echo "  domain       : $(grep -o '<domain name=\"[^\"]*\"' /tmp/stub-ok.xml | head -1)"

echo
echo "############ 2. unknown user is refused, not admitted ############"
curl -s -u "softphone:$SECRET" -X POST \
  --data "section=directory&action=sip_auth&user=sp_BBBBBBBBBBBBBBBB&domain=softphone.internal" \
  http://127.0.0.1:3999/api/softphone/directory > /tmp/stub-no.xml
echo "  a1-hash lines for unknown user: $(grep -c 'a1-hash' /tmp/stub-no.xml) (must be 0)"

echo
echo "############ 3. wrong domain is refused ############"
curl -s -u "softphone:$SECRET" -X POST \
  --data "section=directory&action=sip_auth&user=sp_AAAAAAAAAAAAAAAA&domain=evil.example" \
  http://127.0.0.1:3999/api/softphone/directory > /tmp/stub-bad.xml
echo "  a1-hash lines for foreign domain: $(grep -c 'a1-hash' /tmp/stub-bad.xml) (must be 0)"

echo
echo "############ 4. now let FreeSWITCH perform the lookup ############"
: > /var/log/softphone/xml-curl-lookups.log
docker rm -f sipp-reg >/dev/null 2>&1 || true
docker run -d --rm --network host --name sipp-reg --entrypoint /usr/local/bin/sipp \
  sipp/sipp:latest 2.31.210.157:5070 -sn uac -register \
  -au sp_AAAAAAAAAAAAAAAA -ap "$SIP_PASSWORD" \
  -s 1000 -m 1 -d 25000 -r 1 -nostdin >/dev/null 2>&1
sleep 8

echo "  --- what FreeSWITCH actually sent ---"
grep 'lookup fields=' /var/log/softphone/xml-curl-lookups.log | tail -3 | sed 's/^/    /'
echo "  --- lookups that were served vs refused ---"
echo "    served : $(grep -c 'served directory' /var/log/softphone/xml-curl-lookups.log)"
echo "    refused: $(grep -c 'refusing lookup' /var/log/softphone/xml-curl-lookups.log)"

echo
echo "  --- FreeSWITCH registration table ---"
docker exec softphone-freeswitch sh -c 'fs_cli -p "$FREESWITCH_ESL_PASSWORD" -x "show registrations" 2>&1' | sed 's/^/    /'
docker exec softphone-freeswitch sh -c 'fs_cli -p "$FREESWITCH_ESL_PASSWORD" -x "sofia status profile internal reg" 2>&1' | sed -n '1,20p' | sed 's/^/    /'

docker rm -f sipp-reg >/dev/null 2>&1 || true
