#!/bin/bash
# Produce the isolated host payload. No production Worker deployment.
set -euo pipefail
cd "$(dirname "$0")"
bun test watch.test.ts state.test.ts reference.test.ts edge.test.ts edge-worker.test.ts preview.test.ts limits.test.ts icon.test.ts db.test.ts import-eval.test.ts
mkdir -p dist
bun build.ts
bun build import-eval.ts --target=bun --outfile dist/import-eval.js
bun build integration.ts --target=bun --outfile dist/integration.js
cp ../../node_modules/workers-og/dist/*.wasm dist/
cp -R ../../migrations/{control,stats}-d1 dist/
cp vault.{py,service,timer} backup.{py,service,timer} monitor.{py,service,timer} eval.{service,timer} site.json graph.sh runtime_copy.py graph_copy.py slot_copy.py icon.py smoke.py recovery.py scope-test.py rehearse.py reconcile.py reasons.py run control.ts unit provision.sh slot.sh dist/
