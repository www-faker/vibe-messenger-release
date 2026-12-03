#!/bin/sh
# Runs ON the Raspberry Pi (called by `npm run release` on the PC over SSH).
# Gets the newest released code from GitHub, installs packages and restarts the messenger.
set -e
export PATH="$HOME/.local/node/bin:$HOME/.local/bin:$PATH"
cd "$(dirname "$0")/.."
echo "→ Getting the new release from GitHub…"
git fetch -q origin main
git reset -q --hard origin/main
echo "→ Installing packages…"
npm ci --omit=dev --no-audit --no-fund --loglevel=error
echo "→ Restarting the messenger…"
systemctl --user restart vibe-messenger
sleep 3
systemctl --user is-active --quiet vibe-messenger && echo "✓ Running: $(git log -1 --format='%h %s')" || {
  echo "✗ It did not start. Last log lines:"; journalctl --user -u vibe-messenger -n 30 --no-pager; exit 1; }
