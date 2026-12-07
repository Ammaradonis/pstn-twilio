#!/bin/sh
# Real SIP verification: REGISTER, then DIALPLAN EXECUTION per destination class.
#
# Uses the auth-aware scenarios in infra/verify/sipp/, which address `softphone.internal` so the
# digest realm matches the directory. Everything is local; nothing leaves the box.

set -u
EVID=/var/log/softphone/verification
SIPPDIR=/opt/softphone/infra/verify/sipp
mkdir -p "$EVID"
PASSWORD=$(cat /root/.softphone-stub-password)
TARGET=2.31.210.157:5070
STUBLOG=/var/log/softphone/xml-curl-lookups.log
ESL() { docker exec softphone-freeswitch sh -c "fs_cli -p \"\$FREESWITCH_ESL_PASSWORD\" -x \"$1\" 2>&1"; }
SIPP() { docker run --rm --network host -v "$SIPPDIR:/scen:ro" -v "$EVID:/ev" --entrypoint /usr/local/bin/sipp sipp/sipp:latest "$@"; }

echo "################ 1. REGISTER the test device ################"
: > "$STUBLOG"
docker rm -f sipp-reg >/dev/null 2>&1 || true
docker run -d --rm --network host -v "$SIPPDIR:/scen:ro" -v "$EVID:/ev" --name sipp-reg \
  --entrypoint /usr/local/bin/sipp sipp/sipp:latest \
  -sf /scen/register-auth.xml -au sp_AAAAAAAAAAAAAAAA -ap "$PASSWORD" \
  -r 1 -m 1 -nostdin -trace_msg -message_file /ev/reg-msgs.log \
  "$TARGET" >/dev/null 2>&1
sleep 9

echo "  --- directory lookups FreeSWITCH made (the corrected URL) ---"
grep 'lookup fields=' "$STUBLOG" | tail -3 | sed 's/^/    /'
echo "    served: $(grep -c 'served directory' "$STUBLOG")   refused: $(grep -c 'refusing lookup' "$STUBLOG")"

echo "  --- registration table ---"
ESL "show registrations" | sed 's/^/    /'
echo "  --- internal profile registrations ---"
ESL "sofia status profile internal reg" | sed -n '1,16p' | sed 's/^/    /'

echo "  --- SIP messages sipp exchanged ---"
docker cp sipp-reg:/ev/reg-msgs.log "$EVID/reg-msgs.log" 2>/dev/null || true
grep -E '^(REGISTER|SIP/2.0)' "$EVID/reg-msgs.log" 2>/dev/null | head -6 | sed 's/^/    /'
grep -E 'WWW-Authenticate|Authorization:' "$EVID/reg-msgs.log" 2>/dev/null | sed 's/\(response="\)[^"]*/\1<redacted>/' | head -4 | sed 's/^/    /'
docker rm -f sipp-reg >/dev/null 2>&1 || true

echo
echo "################ 2. DIALPLAN EXECUTION ################"
ESL "console loglevel debug" >/dev/null 2>&1
sleep 1

run_case() {
  dest="$1"; label="$2"; safe=$(echo "$dest" | tr -d '+')
  echo
  echo "  ===== '$dest' — $label ====="
  SIPP -sf /scen/invite-auth.xml -au sp_AAAAAAAAAAAAAAAA -ap "$PASSWORD" -s "$dest" \
    -r 1 -m 1 -nostdin -trace_msg -message_file "/ev/inv-$safe.log" "$TARGET" \
    > "$EVID/sipp-$safe.log" 2>&1 || true

  echo "    --- dialplan extension that matched ---"
  docker logs --since 25s softphone-freeswitch 2>&1 \
    | grep -oE "Parsing the XML Configuration for <context> softphone-[a-z]+|emergency_refusal|premium_rate_refusal|softphone_outbound_refusal|softphone_outbound" \
    | sort -u | head -5 | sed 's/^/      /'

  echo "    --- the decisive log lines ---"
  docker logs --since 25s softphone-freeswitch 2>&1 \
    | grep -iE "emergency|premium|unsupported|refus|gateway/bulkvs|CALL_REJECTED|UNALLOCATED|NO_ROUTE" \
    | tail -6 | sed 's/^/      /'

  echo "    --- SIP responses the caller received ---"
  grep -oE "SIP/2\.0 [0-9]{3} [A-Za-z ]+" "$EVID/sipp-$safe.log" 2>/dev/null | sort -u | head -4 | sed 's/^/      /'
  docker cp "sipp-tmp:/ev/inv-$safe.log" /dev/null >/dev/null 2>&1 || true
}

run_case "911"        "emergency — must be refused"
run_case "9005551234" "premium rate — must be refused"
run_case "+43112"     "international — must be refused"
run_case "4312345678" "permitted NANPA — must route via bulkvs"

echo
echo "################ 3. restore log level ################"
ESL "console loglevel warning" >/dev/null 2>&1
echo "  done"
