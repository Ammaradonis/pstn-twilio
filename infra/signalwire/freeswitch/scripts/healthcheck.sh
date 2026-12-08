#!/bin/sh
# Readiness: the core answers, the browser profile is RUNNING, and WSS is bound.
# Gateway state is NOT a container health criterion (a carrier outage must not restart the
# switch); the host agent reports it to the API, where Diagnostics shows it.
set -eu
FS_CLI=/usr/local/freeswitch/bin/fs_cli
PW="${SIGNALWIRE_FS_ESL_PASSWORD:-}"
[ -n "$PW" ] || { echo "unhealthy: no ESL password in the environment" >&2; exit 1; }
cli() { timeout 4 "$FS_CLI" -p "$PW" -x "$1" 2>/dev/null || true; }
case "$(cli status)" in *UP*) : ;; *) echo "unhealthy: core did not answer" >&2; exit 1 ;; esac
case "$(cli 'sofia status')" in
  *signalwire_browser*RUNNING*) : ;;
  *) echo "unhealthy: signalwire_browser profile is not running" >&2; exit 1 ;;
esac
(ss -lnt 2>/dev/null || netstat -lnt 2>/dev/null) | grep -q ':7443' || { echo "unhealthy: nothing on 7443" >&2; exit 1; }
echo "healthy: core up, signalwire_browser running, WSS bound"
