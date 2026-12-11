#!/usr/bin/env bash
# One-time server setup for the Team Suman booth app on a fresh Vultr Ubuntu 24.04 / 22.04 server.
#
#   sudo bash deploy/setup.sh team.sumankumarjha.com you@example.com
#
# Safe to run again: every step checks what is already done.
set -euo pipefail

DOMAIN="${1:-}"
EMAIL="${2:-}"
APP_NAME="nirc-booth-app"
APP_USER="nircapp"
APP_DIR="/opt/${APP_NAME}"
DATA_DIR="/var/lib/${APP_NAME}"
BACKUP_DIR="/var/backups/${APP_NAME}"
PORT=3000
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

say()  { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m!! %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31mXX %s\033[0m\n' "$*"; exit 1; }

[[ $EUID -eq 0 ]] || die "Run with sudo (or as root)."
[[ -n "$DOMAIN" && -n "$EMAIL" ]] || die "Usage: sudo bash deploy/setup.sh <subdomain> <email for SSL notices>"
grep -qi ubuntu /etc/os-release || die "This script is written for Ubuntu."
[[ -f "$SRC_DIR/package.json" ]] || die "Run this from inside the unzipped app folder."

say "1/9  System packages and security updates"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get upgrade -y
apt-get install -y curl ca-certificates gnupg rsync unzip sqlite3 build-essential python3 \
  nginx certbot python3-certbot-nginx ufw fail2ban unattended-upgrades dnsutils
dpkg-reconfigure -f noninteractive unattended-upgrades >/dev/null 2>&1 || true

say "2/9  Node.js 22 LTS"
if ! command -v node >/dev/null || [[ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
node -v

say "3/9  Firewall (SSH + web only) and brute-force protection"
ufw allow OpenSSH >/dev/null
ufw allow 'Nginx Full' >/dev/null
ufw --force enable
systemctl enable --now fail2ban

say "4/9  App user and folders"
id -u "$APP_USER" >/dev/null 2>&1 || useradd --system --home "$APP_DIR" --shell /usr/sbin/nologin "$APP_USER"
mkdir -p "$APP_DIR" "$DATA_DIR" "$BACKUP_DIR"
if [[ "$SRC_DIR" != "$APP_DIR" ]]; then
  rsync -a --delete --exclude node_modules --exclude data --exclude .env "$SRC_DIR"/ "$APP_DIR"/
fi
chown -R "$APP_USER:$APP_USER" "$APP_DIR" "$DATA_DIR"
chmod 700 "$DATA_DIR" "$BACKUP_DIR"

say "5/9  Install app dependencies"
cd "$APP_DIR"
sudo -u "$APP_USER" -H npm ci --omit=dev --no-audit --no-fund

if [[ ! -f "$APP_DIR/.env" ]]; then
  sed -e "s#^DATA_DIR=.*#DATA_DIR=${DATA_DIR}#" -e "s#^PORT=.*#PORT=${PORT}#" .env.example > .env
  chown "$APP_USER:$APP_USER" .env
  chmod 600 .env
  warn "Created ${APP_DIR}/.env — add your Brevo SMTP details later (see README)."
fi

say "6/9  Background service (starts on boot, restarts on crash)"
sed -e "s#__APP_DIR__#${APP_DIR}#g" -e "s#__APP_USER__#${APP_USER}#g" -e "s#__DATA_DIR__#${DATA_DIR}#g" \
  "$APP_DIR/deploy/nirc-booth-app.service" > /etc/systemd/system/${APP_NAME}.service
systemctl daemon-reload
systemctl enable ${APP_NAME} >/dev/null
systemctl restart ${APP_NAME}
for _ in {1..20}; do curl -fs "http://127.0.0.1:${PORT}/api/health" >/dev/null && break; sleep 1; done
curl -fs "http://127.0.0.1:${PORT}/api/health" >/dev/null || die "App did not start. Check: journalctl -u ${APP_NAME} -n 50"
echo "App is running."

say "7/9  Nginx for ${DOMAIN}"
NGINX_SITE=/etc/nginx/sites-available/${APP_NAME}
if [[ -f "$NGINX_SITE" ]] && grep -q "managed by Certbot" "$NGINX_SITE"; then
  echo "Existing HTTPS config kept."
else
  sed -e "s#__DOMAIN__#${DOMAIN}#g" -e "s#__PORT__#${PORT}#g" "$APP_DIR/deploy/nginx.conf" > "$NGINX_SITE"
fi
ln -sf /etc/nginx/sites-available/${APP_NAME} /etc/nginx/sites-enabled/${APP_NAME}
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl reload nginx

say "8/9  HTTPS certificate"
SERVER_IP="$(curl -fs4 https://api.ipify.org || curl -fs4 ifconfig.me || true)"
DNS_IP="$(dig +short A "$DOMAIN" | tail -n1)"
if [[ -d "/etc/letsencrypt/live/${DOMAIN}" ]]; then
  echo "Certificate already installed."
elif [[ -n "$SERVER_IP" && "$DNS_IP" != "$SERVER_IP" ]]; then
  warn "${DOMAIN} points to '${DNS_IP:-nothing}', but this server is ${SERVER_IP}."
  warn "Fix the DNS A record, wait a few minutes, then run:  sudo certbot --nginx -d ${DOMAIN} --redirect -m ${EMAIL} --agree-tos -n"
else
  certbot --nginx -d "$DOMAIN" --redirect -m "$EMAIL" --agree-tos -n || \
    warn "Certificate failed. Re-run later:  sudo certbot --nginx -d ${DOMAIN} --redirect -m ${EMAIL} --agree-tos -n"
fi

say "9/9  Automatic database backups (every 15 minutes, kept 3 days)"
install -m 755 "$APP_DIR/deploy/backup.sh" /usr/local/bin/${APP_NAME}-backup
cat > /etc/cron.d/${APP_NAME}-backup <<EOF
*/15 * * * * root /usr/local/bin/${APP_NAME}-backup >/dev/null 2>&1
EOF

if ! sqlite3 "$DATA_DIR/app.db" "SELECT 1 FROM users WHERE role='super_admin' LIMIT 1;" 2>/dev/null | grep -q 1; then
  say "Create Suman's super admin login"
  read -rp "Username [suman]: " ADMIN_USER; ADMIN_USER="${ADMIN_USER:-suman}"
  while true; do
    read -rsp "Password (8+ characters): " ADMIN_PASS; echo
    [[ ${#ADMIN_PASS} -ge 8 ]] && break
    warn "Too short, try again."
  done
  cd "$APP_DIR" && sudo -u "$APP_USER" -H node scripts/create-admin.js "$ADMIN_USER" "$ADMIN_PASS" "CS Suman Kumar Jha"
fi

say "Done"
cat <<EOF
  App:      https://${DOMAIN}
  Service:  sudo systemctl status ${APP_NAME}      Logs: sudo journalctl -u ${APP_NAME} -f
  Settings: sudo nano ${APP_DIR}/.env   then   sudo systemctl restart ${APP_NAME}
  Backups:  ${BACKUP_DIR}
  Update:   sudo bash deploy/update.sh /root/nirc-booth-app.zip
EOF
