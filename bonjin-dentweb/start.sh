#!/bin/bash
# 덴트웹 찾기 본진 연결 프로그램이 안 떠 있으면 띄운다 (cron 2분마다).
# 일부러 끄려면 이 폴더에 NO_AUTOSTART 파일을 만든다. 끄기: pkill -f 'dentweb-bridge/bridge.js'
D=~/apps/dentweb-bridge
cd "$D" || exit 1
[ -e NO_AUTOSTART ] && exit 0
exec 9>.ensure.lock; flock -n 9 || exit 0
pgrep -f "$D/bridge.js" >/dev/null && exit 0
[ -s bridge.log ] && tail -n 500 bridge.log > bridge.log.prev
K=$(~/clau/secret-get.sh supabase-offapp-secret-default pw) || exit 1
echo "$(date '+%F %T') 꺼져 있음 → 시작" >> ensure.log
SUPABASE_SECRET="$K" setsid nohup node "$D/bridge.js" > bridge.log 2>&1 < /dev/null 9>&- &
