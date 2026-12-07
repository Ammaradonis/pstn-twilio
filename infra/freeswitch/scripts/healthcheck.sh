#!/bin/sh
# Readiness probe.
#
# The distinction this script exists for: **a listening port is not a working media
# server.** FreeSWITCH opens 7443 before the SIP profile has finished loading, so a naive
# TCP probe reports healthy during exactly the window when a registration would fail.
#
# It checks four things, cheapest first:
#   1. the switch answers `fs_cli` at all;
#   2. the browser-facing profile is RUNNING (mod_sofia loaded and the profile started);
#   3. the carrier gateway is defined;
#   4. the WSS listener is actually bound.
#
# It deliberately does NOT probe the carrier over SIP: that would be traffic to the carrier
# on every interval, and the gateway state is already reported by the bridge.

set -eu

FS_CLI="${FS_CLI:-/usr/local/freeswitch/bin/fs_cli}"
TIMEOUT="${HEALTHCHECK_TIMEOUT:-4}"

# fs_cli authenticates against the Event Socket, whose password is a preprocessor variable
# expanded into event_socket.conf.xml. The container environment still carries it, so it is
# used directly rather than re-parsing XML.
ESL_PASSWORD="${FREESWITCH_ESL_PASSWORD:-}"
if [ -z "$ESL_PASSWORD" ]; then
  echo "unhealthy: FREESWITCH_ESL_PASSWORD is not in the environment, so fs_cli cannot authenticate" >&2
  exit 1
fi

run_cli() {
  timeout "$TIMEOUT" "$FS_CLI" -p "$ESL_PASSWORD" -x "$1" 2>/dev/null || true
}

# 1. Core liveness.
status="$(run_cli 'status')"
if [ -z "$status" ]; then
  echo "unhealthy: the switch did not answer fs_cli" >&2
  exit 1
fi
case "$status" in
  *UP*) : ;;
  *)
    echo "unhealthy: unexpected reply from 'status'" >&2
    exit 1
    ;;
esac

# 2. The browser-facing profile. RUNNING is what makes registration possible; a profile
#    whose port bind failed shows as neither RUNNING nor an obvious error.
profiles="$(run_cli 'sofia status')"
case "$profiles" in
  *internal*RUNNING*) : ;;
  *)
    echo "unhealthy: the internal SIP profile is not running" >&2
    printf '%s\n' "$profiles" | sed 's/^/  /' >&2
    exit 1
    ;;
esac

# 3. The carrier gateway must at least be defined; its state is the bridge's report.
gateway="$(run_cli 'sofia status gateway bulkvs')"
case "$gateway" in
  *bulkvs*) : ;;
  *)
    echo "unhealthy: the bulkvs gateway is not defined" >&2
    exit 1
    ;;
esac

# 4. WSS must actually be bound, or no browser can register regardless of the profile
#    state. Checked from inside the container's own namespace.
if ! (ss -lnt 2>/dev/null || netstat -lnt 2>/dev/null) | grep -q ':7443'; then
  echo "unhealthy: nothing is listening on 7443, so no browser can register" >&2
  exit 1
fi

echo "healthy: core up, internal profile running, carrier gateway defined, WSS bound on 7443"
exit 0
