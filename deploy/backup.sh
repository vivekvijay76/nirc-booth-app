#!/usr/bin/env bash
# Consistent snapshot of the live database (safe while the app is running). Kept 3 days.
set -euo pipefail
DB=/var/lib/nirc-booth-app/app.db
OUT=/var/backups/nirc-booth-app
[[ -f "$DB" ]] || exit 0
mkdir -p "$OUT" && chmod 700 "$OUT"
FILE="$OUT/app-$(date +%Y%m%d-%H%M).db"
sqlite3 "$DB" ".backup '$FILE'"
gzip -f "$FILE"
find "$OUT" -name 'app-*.db.gz' -mtime +3 -delete
