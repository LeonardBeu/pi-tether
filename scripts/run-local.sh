#!/usr/bin/env bash
# One-command local run: relay (serving the Flutter web app) + mock Pi extension.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -f relay/target/release/relay ] && [ ! -f relay/target/release/relay.exe ]; then
  echo "[run-local] building relay..."
  (cd relay && cargo build --release)
fi
if [ ! -f app/build/web/index.html ]; then
  echo "[run-local] building flutter web..."
  (cd app && flutter build web --no-tree-shake-icons)
fi

mkdir -p e2e/.tmp
BIN=$(ls relay/target/release/relay.exe relay/target/release/relay 2>/dev/null | head -1)
PITETHER_WEB_DIR="$PWD/app/build/web" PITETHER_RELAY_PORT=3100 \
  PITETHER_MESH_DB_PATH="$PWD/e2e/.tmp/mesh-local.db" \
  nohup "$BIN" > e2e/.tmp/relay-local.log 2>&1 &
RELAY_PID=$!
(cd e2e && PITETHER_MOCK_PORT=3199 nohup npx tsx mock/index.ts > .tmp/mock-local.log 2>&1 &)

cleanup() { kill "$RELAY_PID" 2>/dev/null || true; pkill -f "tsx mock/index.ts" 2>/dev/null || true; }
trap cleanup EXIT

echo "[run-local] app:  http://127.0.0.1:3100"
echo "[run-local] mock: http://127.0.0.1:3199  (POST /scenario, GET /state)"
echo "[run-local] real extension: PI_TETHER_RELAY=http://127.0.0.1:3100"
echo "[run-local] Ctrl-C to stop."
wait "$RELAY_PID"