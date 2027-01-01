#!/bin/bash
# On a replacement host only. Use a private restored copy, never a live mount.
set -euo pipefail
cd "$(dirname "$0")"
image=ghcr.io/jazware/marco@sha256:ee1894bdca6c76e980e45feee415414932ea93b3012a1185a8b4c42b21e7f0f9
docker image inspect "$image" >/dev/null
python3 - <<'PY'
import shutil
from pathlib import Path
from graph_copy import RESERVE, pin
root = Path('/data/snap')
if root.resolve() != root or root.stat().st_uid != 10001:
    raise SystemExit('expected the restored Marco directory owned by 10001')
if shutil.disk_usage(root).free < RESERVE:
    raise SystemExit('under 15 GiB free')
with pin(root) as files:
    if any(info.st_uid != 10001 or info.st_nlink != 1 for f, info in files.values()):
        raise SystemExit('expected an independent copy owned by 10001')
    print(f'validated file layout and replay chain for {len(files)} files')
PY
docker run -d --pull never --name ta66-graph --restart unless-stopped \
  --stop-timeout 65 --memory 7g --cpus 5 --cap-drop ALL \
  --log-opt max-size=10m --log-opt max-file=3 --security-opt no-new-privileges \
  -p 127.0.0.1:17300:7300 -p 127.0.0.1:17302:7302 \
  --mount type=bind,src=/data/snap,dst=/snap "$image" \
  serve --snapshot /snap --api-read-only --admin-listen 127.0.0.1:7301 \
  --ops-listen 0.0.0.0:7302 --memory 5GiB --jetstream-v2 wss://stream.waow.tech
