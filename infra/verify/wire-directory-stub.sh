#!/bin/sh
# Wire FreeSWITCH's directory lookup to the verifiable stub, and check the SIP test tooling.
#
# This is verification scaffolding, not production: it points `softphone_api_url` at a stub that
# serves ONE fixed test identity, so that the media server's own REGISTER handling and dialplan
# execution can be proven independently of the API, the database and the JWT.
#
# The point of the exercise is the binding path. FreeSWITCH previously requested
# /api/softphone/bridge/directory, which nothing served (404). The corrected binding requests
# /api/softphone/directory, which is what both SoftphoneDirectoryController and this stub serve.

set -u
COMPOSE=/opt/softphone/infra/compose
STUB=/opt/softphone/infra/verify/xml-curl-stub.py
PASSWORD="verify-only-$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 16)"

echo "############ 1. stub present? ############"
ls -l "$STUB" || { echo "  missing — cannot continue"; exit 1; }

echo
echo "############ 2. stop any previous stub, start a fresh one ############"
pkill -f xml-curl-stub.py 2>/dev/null || true
sleep 1
# Bound to loopback only: the stub must never be reachable off the box.
nohup python3 "$STUB" --bind 127.0.0.1 --port 3999 --password "$PASSWORD" \
  > /var/log/softphone/xml-curl-stub.log 2>&1 &
sleep 2
echo "  stub pid: $(pgrep -f xml-curl-stub.py | head -1)"
echo "  listening: $(ss -lnt | grep -c 3999) socket(s) on 3999"
echo "  test password written to /root/.softphone-stub-password (mode 0600, not printed)"
umask 077
printf '%s' "$PASSWORD" > /root/.softphone-stub-password

echo
echo "############ 3. point FreeSWITCH at the stub ############"
cp -a "$COMPOSE/.env" "$COMPOSE/.env.bak-$(date +%Y%m%d%H%M%S)"
if grep -q '^SOFTPHONE_API_URL=' "$COMPOSE/.env"; then
  sed -i 's|^SOFTPHONE_API_URL=.*|SOFTPHONE_API_URL=http://127.0.0.1:3999|' "$COMPOSE/.env"
else
  printf 'SOFTPHONE_API_URL=http://127.0.0.1:3999\n' >> "$COMPOSE/.env"
fi
grep '^SOFTPHONE_API_URL=' "$COMPOSE/.env"

cd "$COMPOSE" || exit 1
docker compose up -d --force-recreate freeswitch >/dev/null 2>&1
sleep 45
echo "  health: $(docker inspect --format '{{.State.Health.Status}}' softphone-freeswitch)"
echo "  sofia:  $(docker exec softphone-freeswitch sh -c 'fs_cli -p "$FREESWITCH_ESL_PASSWORD" -x "sofia status" 2>/dev/null' | grep -c RUNNING) profile(s) RUNNING"

echo
echo "############ 4. is the corrected URL the one FreeSWITCH will use? ############"
docker exec softphone-freeswitch sh -c 'grep -o "gateway-url.*" /etc/freeswitch/autoload_configs/xml_curl.conf.xml' 2>/dev/null
echo "  resolved variables:"
docker exec softphone-freeswitch sh -c 'grep -E "softphone_api_url|xml_curl_secret" /etc/freeswitch/vars_generated.xml | sed "s/=.*/=<set>/"' 2>/dev/null

echo
echo "############ 5. SIP test tooling ############"
if docker image inspect sipp/sipp >/dev/null 2>&1; then
  echo "  sipp image already present"
else
  echo "  pulling sipp image (no cost, no external account)"
  docker pull sipp/sipp:latest >/dev/null 2>&1 && echo "  pulled" || echo "  PULL FAILED"
fi
docker run --rm --entrypoint /usr/bin/sipp sipp/sipp:latest -v 2>&1 | head -3 || \
  docker run --rm --entrypoint sipp sipp/sipp:latest -v 2>&1 | head -3 || echo "  no sipp available"
