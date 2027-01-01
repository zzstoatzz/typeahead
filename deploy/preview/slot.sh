#!/bin/bash
set -euo pipefail
cd /root/live66slot
# A clean install uses data. The existing Helsinki lab host uses fresh.
case "${SLOT_DIRECTORY:-data}" in
 data|fresh) root="$PWD/${SLOT_DIRECTORY:-data}" ;;
 *) exit 2 ;;
esac
test ! -L "$root"
test -s "$root/store/manifest"
test -s "$root/tantivy/index/meta.json"
test -S /var/lib/ta66web/control/slot.sock
docker run -d --name ta66-live --network ta66-live-net --restart unless-stopped \
 --stop-timeout 65 --memory 3900m --cpus 3.5 --pids-limit 300 \
 --log-opt max-size=10m --log-opt max-file=3 --security-opt no-new-privileges \
 --cap-drop ALL --env-file slot.env \
 -p 127.0.0.1:18880:8080 -p 127.0.0.1:18882:8082 \
 -v "$PWD/app:/app:ro" --mount "type=bind,src=$root,dst=/data" \
 -v /var/lib/ta66web/scope:/run/ta66:ro -v /var/lib/ta66web/control:/control:ro \
 --entrypoint /app/run "${SLOT_IMAGE:?set SLOT_IMAGE to the local slot runtime image}"
