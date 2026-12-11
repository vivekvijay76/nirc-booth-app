#!/usr/bin/env bash
# Install a new version of the app. Data, settings (.env) and logins are kept.
#   sudo bash /opt/nirc-booth-app/deploy/update.sh /root/nirc-booth-app.zip
set -euo pipefail
ZIP="${1:-}"
APP_DIR=/opt/nirc-booth-app
APP_USER=nircapp
[[ $EUID -eq 0 ]] || { echo "Run with sudo."; exit 1; }
[[ -f "$ZIP" ]] || { echo "Usage: sudo bash update.sh /path/to/nirc-booth-app.zip"; exit 1; }

echo "==> Backing up the database first"
/usr/local/bin/nirc-booth-app-backup || true

TMP="$(mktemp -d)"
unzip -q "$ZIP" -d "$TMP"
SRC="$TMP"; [[ -f "$SRC/package.json" ]] || SRC="$(dirname "$(find "$TMP" -maxdepth 2 -name package.json | head -n1)")"

echo "==> Copying new files"
rsync -a --delete --exclude node_modules --exclude data --exclude .env "$SRC"/ "$APP_DIR"/
chown -R "$APP_USER:$APP_USER" "$APP_DIR"
cd "$APP_DIR" && sudo -u "$APP_USER" -H npm ci --omit=dev --no-audit --no-fund

echo "==> Restarting"
systemctl restart nirc-booth-app
for _ in {1..20}; do curl -fs http://127.0.0.1:3000/api/health >/dev/null && break; sleep 1; done
if curl -fs http://127.0.0.1:3000/api/health >/dev/null; then echo "Updated and running."; else
  echo "App did not come back. Check: journalctl -u nirc-booth-app -n 50"; exit 1; fi
rm -rf "$TMP"
