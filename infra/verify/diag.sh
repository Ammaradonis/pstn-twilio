#!/bin/sh
# FreeSWITCH deployment diagnostic.
set -u

echo "==================== container ===================="
docker inspect --format 'status={{.State.Status}} restarts={{.RestartCount}} health={{.State.Health.Status}}' softphone-freeswitch

echo
echo "==================== SIP/ESL listeners ===================="
ss -lntu 2>/dev/null | grep -E '8021|7443|5060|5070' || echo '  NONE'

echo
echo "==================== configurations the parser registered ===================="
# The preprocessed tree is the authoritative answer to "did the include work?".
docker exec softphone-freeswitch sh -c 'f=/var/lib/freeswitch/log/freeswitch.xml.fsxml; if [ -f "$f" ]; then grep -o "configuration name=\"[a-z_.]*\"" "$f" | sort -u; else echo "  (no fsxml cache present)"; fi'

echo
echo "==================== autoload files on disk ===================="
docker exec softphone-freeswitch sh -c 'ls -1 /etc/freeswitch/autoload_configs/'

echo
echo "==================== sofia / modules as FreeSWITCH sees them ===================="
docker exec softphone-freeswitch sh -c 'fs_cli -p "$FREESWITCH_ESL_PASSWORD" -x "module_exists mod_sofia" 2>&1; fs_cli -p "$FREESWITCH_ESL_PASSWORD" -x "sofia status" 2>&1 | head -6'

echo
echo "==================== distinctive log lines ===================="
docker logs softphone-freeswitch 2>&1 |
  grep -E '\[ERR\]|\[CRIT\]|Cannot Initialize|Error including|modules\.conf|Successfully Loaded \[' |
  grep -v 'CORE_' |
  tail -25

echo
echo "==================== how many loadable modules initialised ===================="
docker logs softphone-freeswitch 2>&1 | grep -c 'Successfully Loaded \[mod_'
