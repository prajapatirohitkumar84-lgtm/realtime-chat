#!/usr/bin/env bash
# Local demo: no internet, no NAT, calls always connect on one machine.
set -e
cd "$(dirname "$0")"

if [ ! -d node_modules ]; then
  echo "Installing dependencies (one time)..."
  npm install --omit=dev
fi

echo "Starting the chat server. Keep this terminal open."
echo "Open http://localhost:3000 in a normal window and in a private window."
(sleep 2 && (command -v xdg-open >/dev/null && xdg-open http://localhost:3000 || true)) &
node server.js
