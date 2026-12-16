# Team Suman · NIRC 2026 — booth and e-voting management app

Web app (installable on Android and iPhone home screens) for CS Suman Kumar Jha's ICSI NIRC 2026 campaign.
Booth members, e-voting coordinators and reference owners see only their own members, contact them in one tap,
and confirm votes (where cast + preference given to Suman). Suman and admins watch a live dashboard.

Built for a **Vultr cloud server running Ubuntu 24.04** (22.04 also works).

## What's in this folder

| Path | Purpose |
| --- | --- |
| `src/` | Server: Node.js + Express + SQLite (`server.js` API, `db.js` schema, `importer.js` Excel/CSV import, `auth.js` logins, `mail.js` thank-you email) |
| `public/` | The app people use: plain HTML/CSS/JS, installable (manifest + service worker) |
| `deploy/setup.sh` | One-time server setup — run once on the new server |
| `deploy/update.sh` | Installs a newer zip, keeps data and settings |
| `deploy/backup.sh` | Database snapshot every 15 minutes (installed by setup) |
| `deploy/nginx.conf`, `deploy/nirc-booth-app.service` | Web server and background-service templates used by setup |
| `scripts/create-admin.js` | Create or reset a super admin login |
| `import-templates/` | Blank CSV headings for booths, members, references |

## 1. Create the server on Vultr

1. Vultr → **Deploy** → Cloud Compute (Shared CPU) → a Mumbai or Delhi NCR location.
2. Image: **Ubuntu 24.04 LTS x64**. Plan: 1 vCPU / 2 GB RAM is comfortable for polling day (1 GB works).
3. Add your SSH key if you have one; turn on **Automatic Backups** (extra safety on top of the app's own backups).
4. Note the server's **IP address** and root password from the server page.

## 2. Point the subdomain at it

At your domain's DNS, add an **A record**: name `team` (or your subdomain), value = the Vultr IP.
Remove any old A record for the same name. Check from your computer: `ping team.sumankumarjha.com`.

## 3. Upload and run setup

From your computer (PowerShell on Windows, Terminal on Mac), in the folder with the zip:

```bash
scp nirc-booth-app.zip root@SERVER_IP:/root/
ssh root@SERVER_IP
```

On the server:

```bash
apt-get update && apt-get install -y unzip
unzip -o /root/nirc-booth-app.zip -d /root/nirc-booth-app
cd /root/nirc-booth-app
sudo bash deploy/setup.sh team.sumankumarjha.com your-email@example.com
```

Setup takes about 3–5 minutes and does everything:

- installs security updates (and turns on automatic security updates), Node.js 22, Nginx, SQLite
- turns on the firewall (only SSH and web open) and fail2ban against password guessing
- installs the app in `/opt/nirc-booth-app` under its own locked-down user; data in `/var/lib/nirc-booth-app`
- runs it as a background service that starts on boot and restarts if it crashes
- gets a free HTTPS certificate (auto-renews) — if DNS isn't pointing yet, it tells you the one command to run later
- schedules database backups every 15 minutes to `/var/backups/nirc-booth-app` (3 days kept)
- asks you for Suman's super admin username and password

Open `https://team.sumankumarjha.com` and log in.

## 4. Turn on the thank-you email (Brevo)

```bash
sudo nano /opt/nirc-booth-app/.env      # fill SMTP_USER, SMTP_PASS, MAIL_FROM
sudo systemctl restart nirc-booth-app
```
Use a sender on the domain already authenticated in Brevo (SPF/DKIM/DMARC). Email stays off until `SMTP_PASS` is set.

## 5. Load the data (in the app, as admin)

1. **Import → Booth master** — Booth No. (unique key), Venue, Address, City, State, PIN
2. **Team** — create every team member's login; assign booths / e-voting groups and the reference lists they follow (after step 3, so the reference names exist). Team members see their booth voters and reference-list voters in My list and Members, and all booths (read only) in Booths
3. **Import → Member list** — Name, Mobile No., Reference 1, Reference 2, Reference 3, Membership No., Email, ACS/FCS, Member No., In Practice, State, City, PIN, Voting Mode, Booth No., Booth Venue, Member Photos URL (references match a team login's username, full name or mobile)
4. **Import → References** — Membership number, Reference (username or full name; several with commas), Relation
5. **Booths → Cities with fewer than 100 members → Move to e-voting**, then assign each "E-voting: City" group in Team

Members are linked to booths by Booth No.; any number not in the booth master is listed after the import.
Headings are matched loosely. Re-importing updates booths by Booth No. and members by membership number and never touches vote confirmations.

## Everyday commands

| Task | Command |
| --- | --- |
| Status | `sudo systemctl status nirc-booth-app` |
| Live logs | `sudo journalctl -u nirc-booth-app -f` |
| Log files | `/var/lib/nirc-booth-app/logs/app.N.log` (JSON lines; pretty-print with `npx pino-pretty < file`) |
| Restart | `sudo systemctl restart nirc-booth-app` |
| Reset/create a super admin | `cd /opt/nirc-booth-app && sudo -u nircapp node scripts/create-admin.js suman 'NewPassword' "CS Suman Kumar Jha"` |
| Install a new version | upload the zip to `/root/`, then `sudo bash /opt/nirc-booth-app/deploy/update.sh /root/nirc-booth-app.zip` |
| List backups | `ls -lh /var/backups/nirc-booth-app` |
| Restore a backup | `sudo systemctl stop nirc-booth-app && gunzip -c /var/backups/nirc-booth-app/app-YYYYMMDD-HHMM.db.gz > /var/lib/nirc-booth-app/app.db && rm -f /var/lib/nirc-booth-app/app.db-wal /var/lib/nirc-booth-app/app.db-shm && chown nircapp: /var/lib/nirc-booth-app/app.db && sudo systemctl start nirc-booth-app` |

## Android app (APK)

`android/` builds **Team Suman**, an Android app (`com.sumankumarjha.team`) that opens the live site full screen in Chrome (a Trusted Web Activity). It holds no data of its own: every update to the site reaches the app at once.

- **Signing key:** `../android-signing/` (outside this repo, never committed). Keep a backup: every future version of the APK must be signed with this same key, or phones refuse the update.
- **Build:** copy `../android-signing/keystore.properties` to `android/keystore.properties`, then with Android Studio installed:
  ```
  set JAVA_HOME=C:\Program Files\Android\Android Studio\jbr
  cd android && gradlew assembleRelease
  ```
  The APK is `android/app/build/outputs/apk/release/app-release.apk`. For a new version, raise `versionCode` in `android/app/build.gradle` first.
- **No address bar:** the site serves `/.well-known/assetlinks.json` (in `public/.well-known/`) with the signing key's SHA-256 fingerprint. If the key ever changes, update that file too.
- **Installing from a file:** Android asks to allow "Install unknown apps" for WhatsApp / Files the first time.

## Security and privacy built in

- No export or download of member data anywhere; lists are paged (max 100 rows a request); every screen shows "Confidential · viewer's name"
- Each team member sees only their booths, e-voting groups and reference members; admins see all
- Passwords hashed (bcrypt); sessions in secure, HTTP-only cookies; login rate-limited in the app and in Nginx
- Strict browser security headers; member photos fetched by the server and shown only to logged-in users
- Every vote confirmation, undo and admin edit is logged with who and when

## After the election

```bash
sudo systemctl disable --now nirc-booth-app
sudo rm -rf /var/lib/nirc-booth-app /var/backups/nirc-booth-app
```
Then destroy the Vultr server (and its Vultr backups) once results are final.
