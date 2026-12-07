#!/bin/sh
# Run hourly by softphone-wss-cert-check.timer and after every renewal.
#
#   1. If FreeSWITCH still serves a different certificate than wss.pem, restart the
#      `internal` sofia profile so it loads the new one, but only while no call is up:
#      a restart drops the profile's calls. Browsers reconnect and re-register on their own.
#   2. Verify the served chain against the system trust store for the real hostname.
#   3. Exit non-zero (the unit shows "failed", logged at priority err) when verification
#      fails or the certificate expires within WARN_DAYS.
set -eu
NAME=sip.bestsoftphone.site
ADDR=2.31.210.157:7443
PEM=/opt/softphone/infra/compose/certs/wss.pem
VARS=/opt/softphone/infra/freeswitch/conf/vars_generated.xml
CONTAINER=softphone-freeswitch
WARN_DAYS="${WARN_DAYS:-21}"

log() {
  logger -t softphone-wss-cert -p "user.$1" -- "$2"
  echo "$2"
}

served_fingerprint() {
  echo | timeout 10 openssl s_client -connect "$ADDR" -servername "$NAME" 2>/dev/null |
    openssl x509 -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2
}

fs_cli() {
  # The ESL password stays inside this process; it is never echoed or logged.
  docker exec "$CONTAINER" fs_cli -p "$(grep -oP 'esl_password=\K[^"]*' "$VARS")" -x "$1"
}

file_fp="$(openssl x509 -in "$PEM" -noout -fingerprint -sha256 | cut -d= -f2)"
served_fp="$(served_fingerprint || true)"

if [ "$file_fp" != "$served_fp" ]; then
  calls="$(fs_cli 'show calls count' | grep -oE '^[0-9]+' | head -1 || true)"
  if [ "${calls:-unknown}" = 0 ]; then
    log notice "loading the new certificate: restarting sofia profile internal (no active calls)"
    fs_cli 'sofia profile internal restart' >/dev/null
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      sleep 3
      served_fp="$(served_fingerprint || true)"
      [ "$served_fp" = "$file_fp" ] && break
    done
  else
    log warning "new certificate waiting: ${calls:-unknown} active call(s); retrying next run"
  fi
fi

if ! out="$(echo | timeout 10 openssl s_client -connect "$ADDR" -servername "$NAME" \
  -verify_hostname "$NAME" -verify_return_error 2>&1)"; then
  log err "TLS verification FAILED for $NAME at $ADDR"
  exit 1
fi

end="$(echo "$out" | openssl x509 -noout -enddate | cut -d= -f2)"
days=$(( ($(date -d "$end" +%s) - $(date +%s)) / 86400 ))
if [ "$days" -lt "$WARN_DAYS" ]; then
  log err "certificate for $NAME expires in $days days ($end); renewal is not working"
  exit 1
fi
if [ "$served_fp" != "$file_fp" ]; then
  log warning "serving a trusted certificate, but not the newest wss.pem yet; expires in $days days"
  exit 0
fi
log info "ok: $NAME serves a trusted certificate, expires in $days days ($end)"
