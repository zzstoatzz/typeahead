#!/bin/bash
# Run on an isolated Linux host with an already restored store and index.
# Never use a live production directory or a credential from another slot.
set -euo pipefail
cd /root/live66slot
test -s data/store/manifest
test -s data/tantivy/index/meta.json
# Restore the verified control and stats bundle before any service can start.
state=/var/lib/ta66web
test ! -e "$state" && test ! -L "$state" || exit 1
case "${1:-}" in
  --restore) test "$#" -eq 1 && test ! -t 0 || exit 1 ;;
  "") test "$#" -eq 0 && test -s initial.json || exit 1 ;;
  *) exit 2 ;;
esac
test -x app/typeahead-tantivy
test -x app/typeahead-store
test -x app/supervise
test -x /opt/ta66-live/bun
test ! -e gateway.env && test ! -e slot.env || exit 1
umask 077
if [[ ${1:-} == --restore ]]; then
 python3 /opt/ta66-live/recovery.py --restore "$state"
fi
useradd --system --no-create-home --shell /usr/sbin/nologin ta66web
if [[ ${1:-} == --restore ]]; then
 chown ta66web:ta66web "$state" "$state"/{control.db,stats.db,initial.used}
else
 install -d -o ta66web -g ta66web -m700 "$state"
 install -m400 -o ta66web initial.json "$state/initial.json"
fi
install -d -o ta66web -g root -m2750 /var/lib/ta66web/{scope,control}
install -m755 /opt/ta66-live/bun app/bun
install -m755 /opt/ta66-live/run app/run
install -m644 /opt/ta66-live/control.ts app/control.ts
control=$(openssl rand -hex 32)
admin=$(openssl rand -hex 32)
index=$(openssl rand -hex 32)
cat >gateway.env <<ENV
PUBLIC_PORT=18688
SLOT_CONTROL_SECRET=$control
ADMIN_SECRET=$admin
ENV
cat >slot.env <<ENV
SLOT_CONTROL_SECRET=$control
ADMIN_SECRET=$index
CONTROL_URL=http://127.0.0.1:18777
CONTROL_POLL_SECONDS=7
INDEX_SOURCE_ID=typeahead-slot-a-store
INDEX_RETRIEVAL=global-merge
INDEX_MAX_SYNC_LAG_S=120
INDEX_PUSH_INTERVAL_MS=5000
INDEX_MERGE_MIN_SEGMENTS=3
INDEX_MERGE_LEVEL_LOG_SIZE=3
INDEX_MERGE_MIN_LAYER_SIZE=1000
INDEX_MERGE_DELETE_RATIO=0.2
INDEX_MERGE_MAX_DOCS=1000000000
INDEX_MERGE_NICE=19
INDEX_MERGE_WRITE_MB_S=4
INDEX_WARM_SEGMENT_FILES=term,fast,fieldnorm,idx
ENV
docker network create ta66-live-net
install -m644 /opt/ta66-live/unit /etc/systemd/system/ta66-live.service
for ext in timer service; do
 install -m644 "/opt/ta66-live/backup.$ext" "/etc/systemd/system/ta66-backup.$ext"
 install -m644 "/opt/ta66-live/monitor.$ext" "/etc/systemd/system/ta66-monitor.$ext"
 install -m644 "/opt/ta66-live/eval.$ext" "/etc/systemd/system/ta66-eval.$ext"
done
systemctl daemon-reload
systemctl enable --now ta66-live.service ta66-backup.timer ta66-monitor.timer ta66-eval.timer
