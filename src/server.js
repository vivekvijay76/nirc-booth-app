'use strict';
require('dotenv').config();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const multer = require('multer');
const { db, audit, getSetting, setSetting, EVOTING_GROUPS, isEvotingGroup, DATA_DIR, HAS_REF, hasRef, myRefs, REF_PAIRS, pollDay, POLL_DATE_TEXT } = require('./db');
const auth = require('./auth');
const importer = require('./importer');
const { sendMail, mailEnabled } = require('./mail');
const { logger } = require('./logger');

process.on('uncaughtException', (err) => { logger.fatal({ err }, 'uncaught exception'); setTimeout(() => process.exit(1), 500); });
process.on('unhandledRejection', (err) => { logger.error({ err }, 'unhandled promise rejection'); });

const app = express();
const PORT = Number(process.env.PORT || 3000);
const UNDO_MINUTES = Number(process.env.UNDO_MINUTES || 15);
const PAGE_MAX = 100; // no endpoint returns more than this many members at once (no bulk export)

app.set('trust proxy', 1);
app.disable('x-powered-by');
// Bots probe for files with broken %-codes (e.g. /.env%85). Express would throw while decoding them and log a
// server error each time, so refuse such addresses here, quietly.
app.use((req, res, next) => {
  try { decodeURIComponent(req.path); } catch { return res.status(400).type('text').send('Bad request.'); }
  next();
});
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: process.env.NODE_ENV === 'production' ? [] : null,
    },
  },
  crossOriginEmbedderPolicy: false,
}));
app.use(express.json({ limit: '200kb' }));
app.use(auth.loadUser);

// Every API response is private and never cached.
app.use('/api', (req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });

// ---------- Live events (dashboard) ----------
const clients = new Set();
function broadcast(type, payload) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const c of clients) c.write(msg);
}
setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 25000).unref();

// ---------- Helpers ----------
function canAccess(user, memberId) {
  if (auth.isAdmin(user)) return true;
  return !!db.prepare(`SELECT 1 FROM members m WHERE m.id = @id AND (
      m.booth_id IN (SELECT booth_id FROM booth_assignments WHERE user_id = @uid) OR ${myRefs('@uid')})`).get({ id: memberId, uid: user.id });
}

const MEMBER_SELECT = `
  SELECT m.id, m.ref1, m.ref2, m.ref3, m.evoting_group, m.vote_source, m.membership_no, m.category, m.member_no, m.in_practice, m.designation, m.name, m.email, m.mobile, m.city, m.state, m.pincode,
    m.booth_id, ${pollDay('b')} AS poll_day, b.name AS booth_name, b.address AS booth_address, b.kind AS booth_kind, b.region AS booth_region,
    m.photo_url IS NOT NULL AND m.photo_url != '' AS has_photo,
    m.support_status, m.vote_status, m.voted_mode, m.voted_booth_id, vb.name AS voted_booth_name,
    m.preference, m.confirmed_at, cu.name AS confirmed_by_name, m.opted_out, m.notes,
    (SELECT group_concat(u.name, ', ') FROM member_references r JOIN users u ON u.id = r.user_id WHERE r.member_id = m.id) AS reference_names
  FROM members m
  LEFT JOIN booths b ON b.id = m.booth_id
  LEFT JOIN booths vb ON vb.id = m.voted_booth_id
  LEFT JOIN users cu ON cu.id = m.confirmed_by`;

function getMember(id, userId) {
  const m = db.prepare(`${MEMBER_SELECT} WHERE m.id = ?`).get(id);
  if (!m) return null;
  m.references = db.prepare(`SELECT u.id AS user_id, u.name, r.relation FROM member_references r
    JOIN users u ON u.id = r.user_id WHERE r.member_id = ? ORDER BY u.name`).all(id);
  if (userId) {
    m.my_booth = !!db.prepare('SELECT 1 FROM booth_assignments WHERE user_id = ? AND booth_id = ?').get(userId, m.booth_id);
    m.my_ref = !!db.prepare(`SELECT 1 FROM members m WHERE m.id = @id AND ${myRefs('@uid')}`).get({ id, uid: userId });
  }
  return m;
}

function refNamesOf(userId) {
  return db.prepare('SELECT ref_name FROM user_ref_names WHERE user_id = ? ORDER BY TRIM(ref_name) COLLATE NOCASE').all(userId).map(r => r.ref_name);
}

function saveRefNames(userId, names) {
  if (!Array.isArray(names)) return;
  db.prepare('DELETE FROM user_ref_names WHERE user_id = ?').run(userId);
  const ins = db.prepare('INSERT OR IGNORE INTO user_ref_names (user_id, ref_name) VALUES (?,?)');
  for (const n of names) { const t = String(n || '').trim(); if (t) ins.run(userId, t); }
}

function renderTemplate(text, vars) {
  return String(text || '').replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? vars[k] : ''));
}

// ---------- Auth ----------
app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return bad(res, 'Enter your username and password.');
  if (auth.throttle(`${req.ip}|${String(username).toLowerCase()}`)) return bad(res, 'Too many attempts. Try again in 15 minutes.', 429);
  const u = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username).trim().toLowerCase());
  if (!u || !u.active || !auth.checkPassword(String(password), u.password_hash)) return bad(res, 'Wrong username or password.', 401);
  auth.createSession(res, u.id);
  audit(u.id, 'login');
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => { auth.destroySession(req, res); res.json({ ok: true }); });

app.get('/api/me', auth.requireAuth, (req, res) => {
  const u = req.user;
  const booths = db.prepare(`SELECT b.id, b.name, b.address, b.kind FROM booth_assignments a JOIN booths b ON b.id = a.booth_id
    WHERE a.user_id = ? ORDER BY b.kind, b.name`).all(u.id);
  const refCount = db.prepare(`SELECT COUNT(*) AS n FROM members m WHERE ${myRefs('@uid')}`).get({ uid: u.id }).n;
  const refNames = refNamesOf(u.id);
  res.json({ ...u, isAdmin: auth.isAdmin(u), booths, refCount, refNames, mailEnabled: mailEnabled(), undoMinutes: UNDO_MINUTES,
    candidate: process.env.CANDIDATE_NAME || 'CS Suman Kumar Jha' });
});

app.post('/api/me/password', auth.requireAuth, (req, res) => {
  const { current, next } = req.body || {};
  const u = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
  if (!auth.checkPassword(String(current || ''), u.password_hash)) return bad(res, 'Current password is wrong.');
  if (!next || String(next).length < 8) return bad(res, 'New password must be at least 8 characters.');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(auth.hashPassword(String(next)), req.user.id);
  audit(req.user.id, 'password_change');
  res.json({ ok: true });
});

// ---------- Members (team + admin) ----------
app.get('/api/members', auth.requireAuth, (req, res) => {
  const u = req.user;
  const where = [];
  const params = {};
  const admin = auth.isAdmin(u);
  const scope = req.query.scope || (admin ? 'all' : 'mine');

  if (!admin || scope !== 'all') {
    params.uid = u.id;
    if (scope === 'booth') where.push('m.booth_id IN (SELECT booth_id FROM booth_assignments WHERE user_id = @uid)');
    else if (scope === 'ref') where.push(myRefs('@uid'));
    else where.push(`(m.booth_id IN (SELECT booth_id FROM booth_assignments WHERE user_id = @uid) OR ${myRefs('@uid')})`);
  }
  if (req.query.q) {
    params.q = `%${String(req.query.q).trim()}%`;
    where.push(`(m.name LIKE @q OR m.membership_no LIKE @q OR m.member_no LIKE @q OR m.mobile LIKE @q OR m.city LIKE @q
      OR m.designation LIKE @q OR m.ref1 LIKE @q OR m.ref2 LIKE @q OR m.ref3 LIKE @q)`);
  }
  if (['17-18', 'evoting'].includes(req.query.polldate)) {
    params.pd = req.query.polldate;
    where.push(`m.booth_id IN (SELECT b.id FROM booths b WHERE ${pollDay('b')} = @pd)`);
  }
  if (req.query.refgroup === 'referenced') where.push(HAS_REF);
  if (req.query.refgroup === 'others') where.push(`NOT ${HAS_REF}`);
  if (req.query.egroup) {
    if (req.query.egroup === '*') where.push("COALESCE(m.evoting_group, '') != ''");
    else { params.eg = String(req.query.egroup).trim(); where.push('m.evoting_group = @eg COLLATE NOCASE'); }
  }
  if (req.query.ref_name) {
    params.rn = String(req.query.ref_name).trim();
    where.push('(TRIM(m.ref1) = @rn COLLATE NOCASE OR TRIM(m.ref2) = @rn COLLATE NOCASE OR TRIM(m.ref3) = @rn COLLATE NOCASE)');
  }
  if (req.query.vote === 'pending') where.push("m.vote_status = 'Not voted'");
  if (req.query.vote === 'voted') where.push("m.vote_status = 'Voted'");
  if (req.query.vote === 'unlisted') where.push("m.vote_status = 'Voted' AND m.official_list = 0");
  if (req.query.support) { params.support = req.query.support; where.push('m.support_status = @support'); }
  if (req.query.booth_id) { params.booth = Number(req.query.booth_id); where.push('m.booth_id = @booth'); }
  // Name range by first letter, e.g. A to F (either end may be left open).
  const letter = v => (/^[A-Z]$/i.test(String(v || '')) ? String(v).toUpperCase() : null);
  const nf = letter(req.query.name_from), nt = letter(req.query.name_to);
  const byName = !!(nf || nt);
  if (byName) {
    Object.assign(params, { nf: nf || 'A', nt: nt || 'Z' });
    where.push("UPPER(SUBSTR(LTRIM(m.name), 1, 1)) BETWEEN MIN(@nf, @nt) AND MAX(@nf, @nt)");
  }
  if (req.query.ref_user && admin) {
    params.refu = Number(req.query.ref_user);
    where.push(myRefs('@refu'));
  }

  const limit = Math.min(Number(req.query.limit) || 50, PAGE_MAX);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM members m ${w}`).get(params).n;
  const rows = db.prepare(`${MEMBER_SELECT} ${w}
    ORDER BY ${byName ? 'LTRIM(m.name) COLLATE NOCASE, ' : ''}CASE m.support_status WHEN 'Committed' THEN 0 WHEN 'Leaning' THEN 1 WHEN 'Unknown' THEN 2 ELSE 3 END,
      m.vote_status = 'Voted', m.name LIMIT @limit OFFSET @offset`).all({ ...params, limit, offset });
  if (!admin || scope !== 'all') {
    const myBooths = new Set(db.prepare('SELECT booth_id FROM booth_assignments WHERE user_id = ?').all(u.id).map(r => r.booth_id));
    const mine = new Set(db.prepare(`SELECT m.id FROM members m WHERE ${myRefs('@uid')}`).all({ uid: u.id }).map(r => r.id));
    rows.forEach(r => { r.my_booth = myBooths.has(r.booth_id); r.my_ref = mine.has(r.id); });
  }
  res.json({ total, limit, offset, rows });
});

app.get('/api/members/:id', auth.requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!canAccess(req.user, id)) return bad(res, 'This member is not on your list.', 403);
  const m = getMember(id, req.user.id);
  if (!m) return bad(res, 'Member not found.', 404);
  // Admins get the stored photo link so the edit form keeps it (an empty box would erase it on save).
  if (auth.isAdmin(req.user)) m.photo_url = db.prepare('SELECT photo_url FROM members WHERE id = ?').get(id).photo_url || '';
  m.confirmations = db.prepare(`SELECT c.id, c.voted_mode, b.name AS booth_name, c.preference, c.is_primary, c.undone, c.created_at, u.name AS user_name
    FROM confirmations c LEFT JOIN booths b ON b.id = c.booth_id LEFT JOIN users u ON u.id = c.user_id
    WHERE c.member_id = ? ORDER BY c.id DESC LIMIT 20`).all(id);
  m.contacts = db.prepare(`SELECT c.channel, c.purpose, c.created_at, u.name AS user_name FROM contact_log c
    LEFT JOIN users u ON u.id = c.user_id WHERE c.member_id = ? ORDER BY c.id DESC LIMIT 20`).all(id);
  const primary = db.prepare('SELECT user_id, created_at FROM confirmations WHERE member_id = ? AND is_primary = 1 AND undone = 0 ORDER BY id DESC').get(id);
  m.can_undo = !!primary && (auth.isAdmin(req.user) ||
    (primary.user_id === req.user.id && Date.now() - Date.parse(primary.created_at + 'Z') < UNDO_MINUTES * 60000));
  res.json(m);
});

// Share links from Google Drive / Dropbox open a web page, not the picture: turn them into direct image links.
function directPhotoUrl(u) {
  const s = String(u || '').trim();
  const drive = s.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:[^#]*&)?id=)([\w-]{20,})/i);
  if (drive) return `https://drive.google.com/thumbnail?id=${drive[1]}&sz=w400`;
  if (/^https?:\/\/(www\.)?dropbox\.com\//i.test(s)) {
    const t = s.replace(/([?&])dl=0\b/, '$1raw=1');
    return /[?&](raw|dl)=1\b/.test(t) ? t : t + (t.includes('?') ? '&raw=1' : '?raw=1');
  }
  return s;
}

app.get('/api/photo/:id', auth.requireAuth, wrap(async (req, res) => {
  const id = Number(req.params.id);
  if (!canAccess(req.user, id)) return res.status(403).end();
  const m = db.prepare('SELECT photo_url FROM members WHERE id = ?').get(id);
  if (!m || !m.photo_url || !/^https?:\/\//i.test(m.photo_url)) return res.status(404).end();
  const dir = path.join(DATA_DIR, 'photos');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, crypto.createHash('sha1').update(m.photo_url).digest('hex'));
  res.setHeader('Cache-Control', 'private, max-age=86400');
  if (fs.existsSync(file)) {
    const meta = fs.existsSync(file + '.type') ? fs.readFileSync(file + '.type', 'utf8') : 'image/jpeg';
    res.type(meta);
    return res.sendFile(file);
  }
  try {
    const r = await fetch(directPhotoUrl(m.photo_url), { signal: AbortSignal.timeout(8000), redirect: 'follow' });
    const type = r.headers.get('content-type') || '';
    if (!r.ok || !type.startsWith('image/')) return res.status(404).end();
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 3 * 1024 * 1024) return res.status(404).end();
    fs.writeFileSync(file, buf);
    fs.writeFileSync(file + '.type', type);
    res.type(type).send(buf);
  } catch {
    res.status(404).end();
  }
}));

app.post('/api/members/:id/contact', auth.requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!canAccess(req.user, id)) return bad(res, 'This member is not on your list.', 403);
  const { channel, purpose } = req.body || {};
  if (!['call', 'whatsapp', 'email'].includes(channel)) return bad(res, 'Unknown channel.');
  db.prepare('INSERT INTO contact_log (member_id, user_id, channel, purpose) VALUES (?,?,?,?)')
    .run(id, req.user.id, channel, purpose === 'thankyou' ? 'thankyou' : 'reminder');
  res.json({ ok: true });
});

app.patch('/api/members/:id/support', auth.requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!canAccess(req.user, id)) return bad(res, 'This member is not on your list.', 403);
  const s = req.body && req.body.support_status;
  if (!['Committed', 'Leaning', 'Unknown', 'Not with us', 'Wrong number'].includes(s)) return bad(res, 'Unknown status.');
  db.prepare("UPDATE members SET support_status = ?, updated_at = datetime('now') WHERE id = ?").run(s, id);
  audit(req.user.id, 'support_status', { member: id, status: s });
  broadcast('update', { member: id });
  res.json({ ok: true });
});

app.post('/api/members/:id/confirm', auth.requireAuth, wrap(async (req, res) => {
  const id = Number(req.params.id);
  if (!canAccess(req.user, id)) return bad(res, 'This member is not on your list.', 403);
  const m = db.prepare(`SELECT m.*, b.kind AS booth_kind FROM members m LEFT JOIN booths b ON b.id = m.booth_id WHERE m.id = ?`).get(id);
  if (!m) return bad(res, 'Member not found.', 404);
  let { mode } = req.body || {};
  let pref = req.body ? req.body.preference : null;
  pref = pref === '' || pref == null ? null : Number(pref);
  if (pref != null && !(Number.isInteger(pref) && pref >= 0 && pref <= 5)) return bad(res, 'Preference must be 1 to 5, or Not disclosed.');

  let boothId;
  if (mode === 'other' && Number(req.body.booth_id) === m.booth_id) mode = 'registered';
  if (mode === 'registered') boothId = m.booth_id;
  else if (mode === 'other') {
    boothId = Number(req.body.booth_id);
    const ob = db.prepare("SELECT id FROM booths WHERE id = ? AND kind = 'booth'").get(boothId);
    if (!ob) return bad(res, 'Choose the booth where the member voted.');
  } else if (mode === 'evoting') boothId = m.booth_kind === 'evoting' ? m.booth_id : null;
  else return bad(res, 'Choose where the member voted.');

  let second = false;
  let mismatch = false;
  db.transaction(() => {
    const fresh = db.prepare('SELECT vote_status, preference FROM members WHERE id = ?').get(id);
    if (fresh.vote_status === 'Voted') {
      second = true;
      mismatch = pref != null && fresh.preference != null && pref !== fresh.preference;
      db.prepare('INSERT INTO confirmations (member_id, user_id, voted_mode, booth_id, preference, is_primary) VALUES (?,?,?,?,?,0)')
        .run(id, req.user.id, mode, boothId, pref);
      if (fresh.preference == null && pref != null) db.prepare('UPDATE members SET preference = ? WHERE id = ?').run(pref, id);
    } else {
      db.prepare(`UPDATE members SET vote_status = 'Voted', voted_mode = ?, voted_booth_id = ?, preference = ?,
        confirmed_by = ?, confirmed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`)
        .run(mode, boothId, pref, req.user.id, id);
      db.prepare('INSERT INTO confirmations (member_id, user_id, voted_mode, booth_id, preference, is_primary) VALUES (?,?,?,?,?,1)')
        .run(id, req.user.id, mode, boothId, pref);
    }
  })();
  audit(req.user.id, second ? 'confirm_second' : 'confirm', { member: id, mode, booth: boothId, pref });
  broadcast('vote', { member: id, name: m.name, by: req.user.name, second });

  let email = { skipped: true };
  const autoEmail = getSetting('auto_email', '1') === '1';
  if (!second && m.email && !m.opted_out && mailEnabled() && !autoEmail) email = { skipped: true, reason: 'auto_off' };
  if (!second && m.email && !m.opted_out && mailEnabled() && autoEmail) {
    const t = db.prepare("SELECT subject, body FROM templates WHERE key = 'thankyou_email' AND lang = 'en'").get();
    const b = db.prepare(`SELECT b.name, b.address, ${pollDay('b')} AS poll_day FROM booths b WHERE b.id = ?`).get(m.booth_id) || {};
    const vars = { name: m.name, booth: b.name || '', booth_address: b.address || '', sender: req.user.name, poll_date: POLL_DATE_TEXT[b.poll_day] || '' };
    try {
      email = await sendMail({ to: m.email, subject: renderTemplate(t.subject, vars), text: renderTemplate(t.body, vars) });
      if (email.sent) db.prepare("INSERT INTO contact_log (member_id, user_id, channel, purpose) VALUES (?,?,'email','thankyou')").run(id, req.user.id);
    } catch (e) {
      email = { error: 'Thank-you email could not be sent.' };
      logger.error({ err: e, memberId: id, userId: req.user.id }, 'thank-you email failed');
    }
  }
  res.json({ ok: true, second, mismatch, email });
}));

app.post('/api/members/:id/undo', auth.requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!canAccess(req.user, id)) return bad(res, 'This member is not on your list.', 403);
  const primary = db.prepare('SELECT * FROM confirmations WHERE member_id = ? AND is_primary = 1 AND undone = 0 ORDER BY id DESC').get(id);
  if (!primary) return bad(res, 'There is no vote to undo.');
  const within = Date.now() - Date.parse(primary.created_at + 'Z') < UNDO_MINUTES * 60000;
  if (!auth.isAdmin(req.user) && !(primary.user_id === req.user.id && within)) {
    return bad(res, `Only the person who marked it can undo, within ${UNDO_MINUTES} minutes. Ask an admin.`, 403);
  }
  db.transaction(() => {
    db.prepare('UPDATE confirmations SET undone = 1 WHERE member_id = ? AND undone = 0').run(id);
    db.prepare(`UPDATE members SET vote_status = 'Not voted', voted_mode = NULL, voted_booth_id = NULL, preference = NULL,
      confirmed_by = NULL, confirmed_at = NULL, updated_at = datetime('now') WHERE id = ?`).run(id);
  })();
  audit(req.user.id, 'undo_vote', { member: id });
  broadcast('vote', { member: id, undo: true });
  res.json({ ok: true });
});

// ---------- Booths & templates (read for everyone) ----------
app.get('/api/booths', auth.requireAuth, (req, res) => {
  const rows = db.prepare(`SELECT b.*, (SELECT COUNT(*) FROM members m WHERE m.booth_id = b.id) AS member_count,
    (SELECT group_concat(u.name, ', ') FROM booth_assignments a JOIN users u ON u.id = a.user_id WHERE a.booth_id = b.id) AS team_names
    FROM booths b ORDER BY b.kind, b.region, CAST(b.code AS INTEGER), b.code, b.name`).all();
  res.json(rows);
});

app.get('/api/templates', auth.requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM templates ORDER BY key, lang').all());
});

// ---------- Admin ----------
const admin = express.Router();
admin.use(auth.requireAuth, auth.requireAdmin);

const MEMBER_EDITABLE = ['ref1', 'ref2', 'ref3', 'evoting_group', 'membership_no', 'category', 'member_no', 'in_practice', 'designation', 'name', 'email', 'mobile', 'city', 'state', 'pincode', 'booth_id', 'photo_url', 'support_status', 'opted_out', 'notes'];

function memberPayload(body) {
  const out = {};
  for (const k of MEMBER_EDITABLE) if (k in body) out[k] = body[k] === '' ? null : body[k];
  if ('booth_id' in out && out.booth_id != null) out.booth_id = Number(out.booth_id);
  if ('opted_out' in out) out.opted_out = out.opted_out ? 1 : 0;
  if ('mobile' in out && out.mobile) out.mobile = String(out.mobile).replace(/[^\d+]/g, '');
  if ('membership_no' in out) out.membership_no = importer.normMembershipNo(out.membership_no) || null;
  return out;
}

function saveReferences(memberId, refs) {
  if (!Array.isArray(refs)) return;
  db.prepare('DELETE FROM member_references WHERE member_id = ?').run(memberId);
  const ins = db.prepare('INSERT OR IGNORE INTO member_references (member_id, user_id, relation) VALUES (?,?,?)');
  for (const r of refs) if (r && r.user_id) ins.run(memberId, Number(r.user_id), r.relation || null);
}

admin.post('/members', (req, res) => {
  if (req.user.role !== 'super_admin') return bad(res, 'Only the super admin can add members.', 403);
  const d = memberPayload(req.body || {});
  if (!d.membership_no || !d.name) return bad(res, 'Membership number and name are required.');
  try {
    const cols = Object.keys(d);
    const id = db.prepare(`INSERT INTO members (${cols.join(',')}) VALUES (${cols.map(c => '@' + c).join(',')})`).run(d).lastInsertRowid;
    saveReferences(id, req.body.references);
    audit(req.user.id, 'member_create', { member: id });
    res.json({ ok: true, id });
  } catch (e) {
    bad(res, /UNIQUE/.test(e.message) ? `Membership No. ${d.membership_no} already belongs to another member.` : e.message);
  }
});

admin.put('/members/:id', (req, res) => {
  const id = Number(req.params.id);
  const d = memberPayload(req.body || {});
  if ('name' in d && !d.name) return bad(res, 'Name is required.');
  if ('membership_no' in d && !d.membership_no) return bad(res, 'Membership number is required.');
  try {
    db.transaction(() => {
      const cols = Object.keys(d);
      if (cols.length) {
        db.prepare(`UPDATE members SET ${cols.map(c => `${c} = @${c}`).join(', ')}, updated_at = datetime('now') WHERE id = @id`).run({ ...d, id });
      }
      saveReferences(id, req.body.references);
    })();
  } catch (e) {
    return bad(res, /UNIQUE/.test(e.message) ? `Membership No. ${d.membership_no} already belongs to another member.` : e.message);
  }
  audit(req.user.id, 'member_edit', { member: id, fields: Object.keys(d) });
  broadcast('update', { member: id });
  res.json({ ok: true });
});

admin.delete('/members/:id', (req, res) => {
  const id = Number(req.params.id);
  db.prepare('DELETE FROM members WHERE id = ?').run(id);
  audit(req.user.id, 'member_delete', { member: id });
  broadcast('update', { member: id });
  res.json({ ok: true });
});

function boothFields(b, existing) {
  const kind = b.kind === 'evoting' ? 'evoting' : 'booth';
  const code = String(b.code || '').trim() || null;
  const venue = String(b.venue || '').trim() || null;
  const city = String(b.city || '').trim() || null;
  if (kind === 'booth' && !code) throw new Error('Booth No. is required.');
  const name = kind === 'booth' ? importer.boothName(code, venue) : (venue || (existing && existing.name) || '');
  if (!name) throw new Error('Enter a name for the e-voting group.');
  const region = b.region === 'Outside Delhi' || b.region === 'Delhi' ? b.region : importer.regionFor(`${city || ''} ${String(b.state || '')}`);
  return { name, code, venue, address: String(b.address || '').trim() || null, city,
    state: String(b.state || '').trim() || null, pincode: String(b.pincode || '').trim() || null, region, kind };
}
const boothErr = e => (/UNIQUE/.test(e.message) ? (/code/.test(e.message) ? 'A booth with that Booth No. already exists.' : 'A booth with that name already exists.') : e.message);

admin.post('/booths', (req, res) => {
  try {
    const d = boothFields(req.body || {});
    const id = db.prepare(`INSERT INTO booths (name, code, venue, address, city, state, pincode, region, kind)
      VALUES (@name,@code,@venue,@address,@city,@state,@pincode,@region,@kind)`).run(d).lastInsertRowid;
    audit(req.user.id, 'booth_create', { booth: id });
    res.json({ ok: true, id });
  } catch (e) { bad(res, boothErr(e)); }
});

admin.put('/booths/:id', (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM booths WHERE id = ?').get(id);
  if (!existing) return bad(res, 'Booth not found.');
  try {
    const d = boothFields(req.body || {}, existing);
    db.prepare(`UPDATE booths SET name=@name, code=@code, venue=@venue, address=@address, city=@city, state=@state,
      pincode=@pincode, region=@region, kind=@kind WHERE id=@id`).run({ ...d, id });
  } catch (e) { return bad(res, boothErr(e)); }
  audit(req.user.id, 'booth_edit', { booth: id });
  res.json({ ok: true });
});

admin.delete('/booths/:id', (req, res) => {
  const id = Number(req.params.id);
  const n = db.prepare('SELECT COUNT(*) AS n FROM members WHERE booth_id = ?').get(id).n;
  if (n) return bad(res, `${n} members are registered at this booth. Move them first.`);
  db.prepare('DELETE FROM booths WHERE id = ?').run(id);
  audit(req.user.id, 'booth_delete', { booth: id });
  res.json({ ok: true });
});

// Cities: member counts, and moving a small city to e-voting.
admin.get('/cities', (req, res) => {
  res.json(db.prepare(`SELECT COALESCE(NULLIF(TRIM(m.city), ''), 'Unknown city') AS city, COUNT(*) AS members,
      SUM(b.kind = 'evoting') AS evoting
    FROM members m LEFT JOIN booths b ON b.id = m.booth_id GROUP BY 1 ORDER BY members ASC, city`).all());
});

admin.post('/cities/evoting', (req, res) => {
  const city = String((req.body || {}).city || '').trim();
  if (!city) return bad(res, 'Choose a city.');
  const groupId = importer.evotingGroupFor(city);
  const r = db.prepare(`UPDATE members SET booth_id = ?, updated_at = datetime('now')
    WHERE COALESCE(NULLIF(TRIM(city), ''), 'Unknown city') = ? COLLATE NOCASE`).run(groupId, city);
  audit(req.user.id, 'city_to_evoting', { city, moved: r.changes });
  res.json({ ok: true, moved: r.changes, booth_id: groupId });
});

// Super admin only: download all logins as an Excel file (Name, Mobile No., User Name).
admin.get('/users/export', async (req, res, next) => {
  if (req.user.role !== 'super_admin') return bad(res, 'Only the super admin can export users.', 403);
  try {
    const rows = db.prepare(`SELECT name, mobile, username FROM users ORDER BY TRIM(name) COLLATE NOCASE, username`).all();
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Users');
    ws.columns = [
      { header: 'Name', key: 'name', width: 30 },
      { header: 'Mobile No.', key: 'mobile', width: 16, style: { numFmt: '@' } },
      { header: 'User Name', key: 'username', width: 22 },
    ];
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    rows.forEach(r => ws.addRow({ name: r.name, mobile: String(r.mobile || ''), username: r.username }));
    audit(req.user.id, 'users_export', { count: rows.length });
    const day = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="users-${day}.xlsx"`);
    res.setHeader('Cache-Control', 'no-store');
    await wb.xlsx.write(res);
    res.end();
  } catch (e) { next(e); }
});

admin.get('/users', (req, res) => {
  res.json(db.prepare(`SELECT u.id, u.name, u.username, u.mobile, u.role, u.target, u.active,
      (SELECT group_concat(booth_id) FROM booth_assignments a WHERE a.user_id = u.id) AS booth_ids,
      (SELECT group_concat(b.name, ', ') FROM booth_assignments a JOIN booths b ON b.id = a.booth_id WHERE a.user_id = u.id) AS booth_names,
      COALESCE(rc.n, 0) AS ref_count
    FROM users u LEFT JOIN (SELECT user_id, COUNT(*) AS n FROM (${REF_PAIRS}) GROUP BY user_id) rc ON rc.user_id = u.id
    ORDER BY u.role, u.name`).all().map(u => ({ ...u, ref_names: refNamesOf(u.id) })));
});

function checkRoleChange(req, role) {
  if (role && role !== 'team' && req.user.role !== 'super_admin') return 'Only the super admin can create or change admins.';
  return null;
}

admin.post('/users', (req, res) => {
  const b = req.body || {};
  if (!b.name || !b.username || !b.password) return bad(res, 'Name, username and password are required.');
  if (String(b.password).length < 8) return bad(res, 'Password must be at least 8 characters.');
  const username = String(b.username).trim().toLowerCase();
  if (/\s/.test(username)) return bad(res, 'Username cannot contain spaces.');
  const role = ['super_admin', 'admin', 'team'].includes(b.role) ? b.role : 'team';
  const err = checkRoleChange(req, role);
  if (err) return bad(res, err, 403);
  try {
    const id = db.prepare('INSERT INTO users (name, username, mobile, password_hash, role) VALUES (?,?,?,?,?)')
      .run(b.name.trim(), username, b.mobile || null, auth.hashPassword(String(b.password)), role).lastInsertRowid;
    saveRefNames(id, b.ref_names);
    if (Array.isArray(b.booth_ids)) {
      const ins = db.prepare('INSERT OR IGNORE INTO booth_assignments (user_id, booth_id) VALUES (?,?)');
      b.booth_ids.forEach(bid => ins.run(id, Number(bid)));
    }
    audit(req.user.id, 'user_create', { user: id });
    res.json({ ok: true, id });
  } catch (e) { bad(res, /UNIQUE/.test(e.message) ? 'That username is taken.' : e.message); }
});

admin.put('/users/:id', (req, res) => {
  const id = Number(req.params.id);
  const b = req.body || {};
  const target = db.prepare('SELECT role FROM users WHERE id = ?').get(id);
  if (!target) return bad(res, 'User not found.', 404);
  if (target.role !== 'team' && req.user.role !== 'super_admin' && id !== req.user.id) return bad(res, 'Only the super admin can edit admins.', 403);
  const role = ['super_admin', 'admin', 'team'].includes(b.role) ? b.role : target.role;
  if (role !== target.role && req.user.role !== 'super_admin') return bad(res, 'Only the super admin can change roles.', 403);
  if (id === req.user.id && (b.active === false || role !== target.role)) return bad(res, 'You cannot deactivate or change your own role.');
  if (b.password && req.user.role !== 'super_admin') return bad(res, 'Only the super admin can reset passwords.', 403);
  db.transaction(() => {
    db.prepare('UPDATE users SET name = COALESCE(?, name), mobile = ?, role = ?, active = ? WHERE id = ?')
      .run(b.name || null, b.mobile || null, role, b.active === false ? 0 : 1, id);
    saveRefNames(id, b.ref_names);
    if (b.password) {
      if (String(b.password).length < 8) throw new Error('Password must be at least 8 characters.');
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(auth.hashPassword(String(b.password)), id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    }
    if (b.active === false) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    if (Array.isArray(b.booth_ids)) {
      db.prepare('DELETE FROM booth_assignments WHERE user_id = ?').run(id);
      const ins = db.prepare('INSERT OR IGNORE INTO booth_assignments (user_id, booth_id) VALUES (?,?)');
      b.booth_ids.forEach(bid => ins.run(id, Number(bid)));
    }
  })();
  audit(req.user.id, b.password ? 'user_edit_password_reset' : 'user_edit', { user: id });
  res.json({ ok: true });
});

// Super admin only. Vote confirmations and contact history stay; they just lose the person's name.
admin.delete('/users/:id', (req, res) => {
  if (req.user.role !== 'super_admin') return bad(res, 'Only the super admin can delete users.', 403);
  const id = Number(req.params.id);
  if (id === req.user.id) return bad(res, 'You cannot delete your own login.');
  const u = db.prepare('SELECT name, username, role FROM users WHERE id = ?').get(id);
  if (!u) return bad(res, 'User not found.', 404);
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  audit(req.user.id, 'user_delete', { user: id, name: u.name, username: u.username, role: u.role });
  res.json({ ok: true });
});

// Automatic thank-you email after a vote is marked: on/off (manual emails are not affected).
admin.get('/settings', (req, res) => res.json({ autoEmail: getSetting('auto_email', '1') === '1', mailEnabled: mailEnabled() }));
admin.put('/settings/auto-email', (req, res) => {
  const on = !!(req.body && req.body.on);
  setSetting('auto_email', on ? '1' : '0');
  audit(req.user.id, 'auto_email_' + (on ? 'on' : 'off'));
  res.json({ autoEmail: on, mailEnabled: mailEnabled() });
});

admin.put('/templates', (req, res) => {
  const list = Array.isArray(req.body) ? req.body : [];
  const up = db.prepare('UPDATE templates SET subject = ?, body = ? WHERE key = ? AND lang = ?');
  db.transaction(() => list.forEach(t => { if (t.body) up.run(t.subject || null, t.body, t.key, t.lang); }))();
  audit(req.user.id, 'templates_edit');
  res.json({ ok: true });
});

admin.post('/import/:type', upload.single('file'), wrap(async (req, res) => {
  if (!req.file) return bad(res, 'Choose a file to upload.');
  const rows = await importer.readRows(req.file);
  const fn = { members: importer.importMembers, booths: importer.importBooths, references: importer.importReferences }[req.params.type];
  if (!fn) return bad(res, 'Unknown import type.');
  const result = fn(rows);
  if (result.error) return res.status(400).json(result);
  audit(req.user.id, `import_${req.params.type}`, { rows: rows.length, ...result, unknownRefs: undefined });
  broadcast('update', { import: req.params.type });
  res.json({ rows: rows.length, ...result });
}));

// Reference names from the member list (Reference 1-3), with progress; "Others" is the general list.
admin.get('/references', (req, res) => {
  const rows = db.prepare(`WITH r AS (
      SELECT id, ref1 AS ref FROM members WHERE COALESCE(ref1, '') != ''
      UNION SELECT id, ref2 FROM members WHERE COALESCE(ref2, '') != ''
      UNION SELECT id, ref3 FROM members WHERE COALESCE(ref3, '') != '')
    SELECT r.ref AS name, COUNT(DISTINCT m.id) AS members,
      SUM(m.support_status = 'Committed') AS committed,
      SUM(m.vote_status = 'Voted') AS voted,
      SUM(m.preference = 1) AS first_pref
    FROM r JOIN members m ON m.id = r.id
    GROUP BY r.ref COLLATE NOCASE ORDER BY TRIM(r.ref) COLLATE NOCASE, r.ref`).all();
  const totals = db.prepare(`SELECT SUM(${HAS_REF}) AS referenced, SUM(NOT ${HAS_REF}) AS others,
      SUM(NOT ${HAS_REF} AND vote_status = 'Voted') AS others_voted, SUM(NOT ${HAS_REF} AND support_status = 'Committed') AS others_committed,
      SUM(${HAS_REF} AND support_status = 'Committed') AS ref_committed, SUM(${HAS_REF} AND vote_status = 'Voted') AS ref_voted,
      SUM(${HAS_REF} AND preference = 1) AS ref_first_pref
    FROM members m`).get();
  const groups = db.prepare(`SELECT evoting_group AS name, COUNT(*) AS members FROM members WHERE COALESCE(evoting_group, '') != ''
    GROUP BY evoting_group COLLATE NOCASE ORDER BY evoting_group COLLATE NOCASE`).all();
  res.json({ rows, totals, groups });
});

// ---------- Bulk email to the members of chosen references (super admin) ----------
// Sends one email per address (duplicates removed), slowly, in the background; progress is polled.
const BULK_GAP_MS = Number(process.env.BULK_EMAIL_GAP_MS || 600);
let bulkJob = null;
function bulkRecipients(refs, key, skipSent) {
  const rows = db.prepare(`SELECT m.id, m.name, LOWER(TRIM(m.email)) AS email, m.opted_out, b.name AS booth, b.address AS booth_address, ${pollDay('b')} AS poll_day,
      EXISTS (SELECT 1 FROM email_sends s WHERE s.template_key = @key AND s.ok = 1 AND s.email = LOWER(TRIM(m.email))) AS sent
    FROM members m LEFT JOIN booths b ON b.id = m.booth_id
    WHERE EXISTS (SELECT 1 FROM json_each(@refs) j WHERE m.ref1 = j.value COLLATE NOCASE OR m.ref2 = j.value COLLATE NOCASE OR m.ref3 = j.value COLLATE NOCASE)
    ORDER BY m.name COLLATE NOCASE`).all({ refs: JSON.stringify(refs), key });
  const seen = new Set(); const out = []; let noEmail = 0, optedOut = 0, dupes = 0, alreadySent = 0;
  for (const r of rows) {
    if (!r.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r.email)) { noEmail++; continue; }
    if (r.opted_out) { optedOut++; continue; }
    if (seen.has(r.email)) { dupes++; continue; }
    seen.add(r.email);
    if (r.sent && skipSent) { alreadySent++; continue; }
    out.push(r);
  }
  return { members: rows.length, noEmail, optedOut, dupes, alreadySent, list: out };
}
function bulkInput(req, res) {
  if (req.user.role !== 'super_admin') { bad(res, 'Only the super admin can send bulk email.', 403); return null; }
  const b = req.body || {};
  const refs = (Array.isArray(b.refs) ? b.refs : []).map(r => String(r || '').trim()).filter(Boolean).slice(0, 500);
  if (!refs.length) { bad(res, 'Select at least one reference.'); return null; }
  const t = db.prepare("SELECT key, subject, body FROM templates WHERE key = ? AND lang = 'en'").get(String(b.key || ''));
  if (!t || !t.key.endsWith('_email')) { bad(res, 'Choose an email template.'); return null; }
  return { refs, t, skipSent: b.skipSent !== false };
}
const bulkStatus = () => bulkJob && { id: bulkJob.id, key: bulkJob.key, total: bulkJob.total, sent: bulkJob.sent, failed: bulkJob.failed,
  done: bulkJob.done, stopped: bulkJob.stopped, error: bulkJob.error, started_at: bulkJob.started_at };

admin.post('/bulk-email/preview', (req, res) => {
  const inp = bulkInput(req, res); if (!inp) return;
  const r = bulkRecipients(inp.refs, inp.t.key, inp.skipSent);
  const s = r.list[0] || { name: 'Member name' };
  const vars = { name: s.name, booth: s.booth || '', booth_address: s.booth_address || '', sender: req.user.name, poll_date: POLL_DATE_TEXT[s.poll_day] || '' };
  res.json({ members: r.members, noEmail: r.noEmail, optedOut: r.optedOut, dupes: r.dupes, alreadySent: r.alreadySent, recipients: r.list.length,
    mailEnabled: mailEnabled(), running: !!(bulkJob && !bulkJob.done), sample: { to: s.email || '', subject: renderTemplate(inp.t.subject, vars), body: renderTemplate(inp.t.body, vars) } });
});

admin.post('/bulk-email', (req, res) => {
  const inp = bulkInput(req, res); if (!inp) return;
  if (!mailEnabled()) return bad(res, 'Email sending is not set up on the server.');
  if (bulkJob && !bulkJob.done) return bad(res, 'A bulk email is already being sent. Wait for it to finish.');
  const { list } = bulkRecipients(inp.refs, inp.t.key, inp.skipSent);
  if (!list.length) return bad(res, 'Nobody left to send to.');
  const job = bulkJob = { id: crypto.randomUUID(), key: inp.t.key, total: list.length, sent: 0, failed: 0, done: false, stopped: false, error: null, started_at: new Date().toISOString() };
  audit(req.user.id, 'bulk_email_start', { key: inp.t.key, refs: inp.refs, total: list.length });
  const sender = req.user.name, userId = req.user.id, t = inp.t;
  const logSend = db.prepare('INSERT INTO email_sends (member_id, email, template_key, user_id, ok, error) VALUES (?,?,?,?,?,?)');
  const logContact = db.prepare("INSERT INTO contact_log (member_id, user_id, channel, purpose) VALUES (?,?,'email',?)");
  const purpose = /thank|gratitude/.test(t.key) ? 'thankyou' : 'reminder';
  (async () => {
    let streak = 0;
    for (const m of list) {
      if (job.stopped) break;
      const vars = { name: m.name, booth: m.booth || '', booth_address: m.booth_address || '', sender, poll_date: POLL_DATE_TEXT[m.poll_day] || '' };
      try {
        await sendMail({ to: m.email, subject: renderTemplate(t.subject, vars), text: renderTemplate(t.body, vars) });
        logSend.run(m.id, m.email, t.key, userId, 1, null); logContact.run(m.id, userId, purpose);
        job.sent++; streak = 0;
      } catch (e) {
        job.failed++; streak++;
        logSend.run(m.id, m.email, t.key, userId, 0, String(e.message || e).slice(0, 300));
        logger.warn({ err: e, memberId: m.id }, 'bulk email failed');
        if (streak >= 10) { job.error = 'Stopped after 10 failures in a row: ' + String(e.message || e).slice(0, 200); break; }
      }
      await new Promise(r => setTimeout(r, BULK_GAP_MS));
    }
    job.done = true;
    audit(userId, 'bulk_email_end', { key: t.key, sent: job.sent, failed: job.failed, stopped: job.stopped, error: job.error });
    logger.info({ key: t.key, sent: job.sent, failed: job.failed }, 'bulk email finished');
  })().catch(e => { job.done = true; job.error = 'Stopped: ' + e.message; logger.error({ err: e }, 'bulk email crashed'); });
  res.json(bulkStatus());
});

admin.get('/bulk-email/status', (req, res) => res.json(bulkStatus() || {}));
admin.post('/bulk-email/stop', (req, res) => {
  if (req.user.role !== 'super_admin') return bad(res, 'Only the super admin can send bulk email.', 403);
  if (bulkJob && !bulkJob.done) { bulkJob.stopped = true; audit(req.user.id, 'bulk_email_stop'); }
  res.json(bulkStatus() || {});
});

admin.get('/dashboard', (req, res) => {
  const one = sql => db.prepare(sql).get();
  const headline = one(`SELECT
      COUNT(*) AS members,
      SUM(support_status = 'Committed') AS committed,
      SUM(support_status = 'Committed' AND vote_status = 'Voted') AS committed_voted,
      SUM(vote_status = 'Voted') AS voted,
      SUM(voted_mode = 'other') AS voted_elsewhere,
      SUM(voted_mode = 'evoting') AS voted_evoting,
      SUM(vote_status = 'Voted' AND preference = 1) AS first_pref,
      SUM(support_status = 'Wrong number') AS wrong_number,
      (SELECT COUNT(*) FROM members WHERE support_status = 'Wrong number') AS wrong_number_all,
      COUNT(*) AS referenced,
      SUM(vote_status = 'Voted') AS referenced_voted
    FROM members m WHERE ${HAS_REF}`);
  const prefs = db.prepare(`SELECT COALESCE(preference, -1) AS preference, COUNT(*) AS n FROM members m
    WHERE vote_status = 'Voted' AND ${HAS_REF} GROUP BY 1 ORDER BY 1`).all();
  const booths = db.prepare(`SELECT b.id, b.name, b.address, b.region, b.kind, ${pollDay('b')} AS poll_day,
      (SELECT group_concat(u.name, ', ') FROM booth_assignments a JOIN users u ON u.id = a.user_id WHERE a.booth_id = b.id) AS team,
      COUNT(m.id) AS members,
      SUM(${HAS_REF}) AS referenced,
      SUM(m.support_status = 'Committed') AS committed,
      SUM(m.support_status = 'Committed' AND m.vote_status = 'Voted') AS committed_voted,
      SUM(m.vote_status = 'Voted') AS voted,
      SUM(m.preference = 1) AS first_pref,
      (SELECT COUNT(*) FROM members x WHERE x.voted_booth_id = b.id AND x.voted_mode = 'other' AND ${hasRef('x')}) AS cast_here_from_elsewhere
    FROM booths b LEFT JOIN members m ON m.booth_id = b.id AND ${HAS_REF}
    GROUP BY b.id ORDER BY b.kind, (CAST(SUM(m.support_status = 'Committed' AND m.vote_status = 'Voted') AS REAL) / MAX(SUM(m.support_status = 'Committed'), 1)), b.name`).all();
  const leaderboard = db.prepare(`SELECT u.id, u.name, u.target,
      COUNT(m.id) AS tagged,
      SUM(m.vote_status = 'Voted') AS voted,
      SUM(m.preference = 1) AS first_pref
    FROM users u JOIN (${REF_PAIRS}) p ON p.user_id = u.id JOIN members m ON m.id = p.member_id AND ${HAS_REF}
    GROUP BY u.id ORDER BY voted DESC, tagged DESC`).all();
  // Whole electorate (every member on the list), for overall turnout and the quota.
  const overall = one(`SELECT COUNT(*) AS members, SUM(vote_status = 'Voted') AS voted,
      SUM(vote_status = 'Voted' AND preference = 1) AS first_pref FROM members`);
  overall.seats = Number(process.env.NIRC_SEATS || 12);
  overall.candidates = Number(process.env.NIRC_CANDIDATES || 26);
  const unlisted = one(`SELECT COUNT(*) AS n FROM members WHERE vote_status = 'Voted' AND official_list = 0`).n;
  const mismatches = one(`SELECT COUNT(DISTINCT c.member_id) AS n FROM confirmations c JOIN members m ON m.id = c.member_id
    WHERE c.undone = 0 AND c.is_primary = 0 AND c.preference IS NOT NULL AND m.preference IS NOT NULL AND c.preference != m.preference`).n;
  const recent = db.prepare(`SELECT c.created_at, c.is_primary, c.voted_mode, c.preference, m.id AS member_id, m.name AS member, u.name AS by_name, b.name AS booth
    FROM confirmations c JOIN members m ON m.id = c.member_id LEFT JOIN users u ON u.id = c.user_id LEFT JOIN booths b ON b.id = c.booth_id
    WHERE c.undone = 0 AND ${HAS_REF} ORDER BY c.id DESC LIMIT 15`).all();
  // Booth-wise team: who manages each booth and how many votes each of them has confirmed there.
  const boothTeam = db.prepare(`SELECT b.id AS booth_id, b.code, b.name, b.kind,
      (SELECT COUNT(*) FROM members x WHERE x.booth_id = b.id AND ${hasRef('x')}) AS registered,
      (SELECT COUNT(*) FROM members x WHERE x.voted_booth_id = b.id AND x.vote_status = 'Voted' AND ${hasRef('x')}) AS voted_here,
      u.id AS user_id, u.name AS user_name, u.mobile AS user_mobile,
      (SELECT COUNT(*) FROM confirmations c JOIN members x ON x.id = c.member_id
        WHERE c.user_id = u.id AND c.booth_id = b.id AND c.is_primary = 1 AND c.undone = 0 AND ${hasRef('x')}) AS confirmed_here,
      (SELECT COUNT(*) FROM confirmations c JOIN members x ON x.id = c.member_id
        WHERE c.user_id = u.id AND c.is_primary = 1 AND c.undone = 0 AND ${hasRef('x')}) AS confirmed_total
    FROM booths b LEFT JOIN booth_assignments a ON a.booth_id = b.id LEFT JOIN users u ON u.id = a.user_id
    WHERE b.kind = 'booth' OR a.user_id IS NOT NULL
    ORDER BY b.kind, b.id, u.name`).all();
  // Referenced voters by polling day: polling booths (17 or 18 Dec) and e-voting.
  const pollDays = db.prepare(`SELECT ${pollDay('b')} AS day, COUNT(*) AS referenced,
      SUM(m.vote_status = 'Voted') AS voted,
      SUM(m.support_status = 'Committed') AS committed,
      SUM(m.support_status = 'Committed' AND m.vote_status = 'Voted') AS committed_voted,
      COUNT(DISTINCT b.id) AS centres
    FROM members m JOIN booths b ON b.id = m.booth_id WHERE ${HAS_REF} GROUP BY 1`).all();
  // City-wise: every voter on the list (not only referenced), grouped by city ignoring case and spaces.
  const cities = db.prepare(`SELECT COALESCE(NULLIF(UPPER(TRIM(m.city)), ''), 'UNKNOWN CITY') AS city,
      COUNT(*) AS total,
      SUM(${HAS_REF}) AS referenced,
      SUM(m.support_status = 'Committed') AS committed,
      SUM(m.vote_status = 'Voted') AS voted,
      SUM(m.vote_status = 'Voted' AND m.preference = 1) AS first_pref,
      SUM(m.support_status = 'Wrong number') AS wrong_number
    FROM members m GROUP BY 1 ORDER BY total DESC, city`).all();
  // E-voting members: outreach groups (not references), members in real reference lists, and the rest.
  const evoting = db.prepare(`SELECT CASE WHEN COALESCE(m.evoting_group, '') != '' THEN m.evoting_group
        WHEN ${HAS_REF} THEN '~ref' ELSE '~none' END AS grp,
      COUNT(*) AS members, SUM(m.vote_status = 'Voted') AS voted,
      SUM(m.vote_status = 'Voted' AND m.preference = 1) AS p1, SUM(m.vote_status = 'Voted' AND m.preference = 2) AS p2,
      SUM(m.vote_status = 'Voted' AND m.preference BETWEEN 3 AND 5) AS p35,
      SUM(m.vote_status = 'Voted' AND (m.preference = 0 OR (m.preference IS NULL AND COALESCE(m.vote_source, '') != 'official'))) AS undisclosed,
      SUM(m.vote_status = 'Voted' AND m.preference IS NULL AND m.vote_source = 'official') AS official
    FROM members m LEFT JOIN booths b ON b.id = m.booth_id
    WHERE b.kind = 'evoting' OR COALESCE(m.evoting_group, '') != ''
    GROUP BY 1 ORDER BY 1 COLLATE NOCASE`).all();
  // Who voted for Suman: referenced voters, non-referenced (e-voting groups / everyone else).
  const favour = db.prepare(`SELECT CASE WHEN ${HAS_REF} THEN 'ref' WHEN COALESCE(m.evoting_group, '') != '' THEN 'egroup' ELSE 'other' END AS k,
      COUNT(*) AS members, SUM(m.vote_status = 'Voted') AS voted,
      SUM(m.vote_status = 'Voted' AND m.preference = 1) AS p1, SUM(m.vote_status = 'Voted' AND m.preference = 2) AS p2,
      SUM(m.vote_status = 'Voted' AND m.preference BETWEEN 3 AND 5) AS p35,
      SUM(m.vote_status = 'Voted' AND (m.preference = 0 OR (m.preference IS NULL AND COALESCE(m.vote_source, '') != 'official'))) AS undisclosed,
      SUM(m.vote_status = 'Voted' AND m.preference IS NULL AND m.vote_source = 'official') AS official
    FROM members m GROUP BY 1`).all();
  res.json({ headline, prefs, pollDays, booths, boothTeam, leaderboard, mismatches, recent, cities, evoting, favour, unlisted, overall, at: new Date().toISOString() });
});

admin.get('/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  clients.add(res);
  req.on('close', () => clients.delete(res));
});

app.get('/api/health', (req, res) => { db.prepare('SELECT 1').get(); res.json({ ok: true }); });

app.use('/api/admin', admin);
app.use('/api', (req, res) => bad(res, 'Not found.', 404));

// ---------- Static front end ----------
const pub = path.join(__dirname, '..', 'public');
// Digital Asset Links: lets the Android app (android/) open this site full screen, without Chrome's address bar.
// express.static skips dot-folders, so serve it explicitly.
app.get('/.well-known/assetlinks.json', (req, res) => { res.type('application/json'); res.setHeader('Cache-Control', 'public, max-age=3600'); res.sendFile(path.join(pub, '.well-known', 'assetlinks.json')); });
app.get('/sw.js', (req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.sendFile(path.join(pub, 'sw.js')); });
// The app's code (page, script, styles, manifest) is re-checked on every load (a cheap 304 when unchanged),
// so a deploy reaches phones at once; images and fonts may be reused for an hour.
app.use(express.static(pub, { index: 'index.html', maxAge: '1h', setHeaders: (res, file) => {
  if (/\.(html|js|css|webmanifest)$/i.test(file)) res.setHeader('Cache-Control', 'no-cache');
} }));
app.get('*', (req, res) => res.sendFile(path.join(pub, 'index.html')));

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  // Client mistakes (bad JSON, body too large, undecodable address) are not server faults: answer with their
  // own 4xx code and keep them out of the error log.
  const status = Number(err.status || err.statusCode) || (err instanceof URIError ? 400 : 500);
  if (status >= 400 && status < 500) {
    logger.debug({ status, method: req.method, url: req.originalUrl, msg: err.message }, 'client error');
    if (res.headersSent) return;
    return bad(res, status === 413 ? 'Request too large.' : 'Bad request.', status);
  }
  logger.error({ err, method: req.method, url: req.originalUrl, userId: req.user && req.user.id }, 'request failed');
  if (res.headersSent) return;
  bad(res, err.message && err.message.length < 200 ? err.message : 'Something went wrong.', 500);
});

// First run without a terminal (e.g. cPanel): create the super admin from environment variables.
if (process.env.INIT_ADMIN_USER && process.env.INIT_ADMIN_PASSWORD &&
    !db.prepare("SELECT 1 FROM users WHERE role = 'super_admin'").get()) {
  db.prepare("INSERT INTO users (name, username, password_hash, role) VALUES (?,?,?,'super_admin')")
    .run(process.env.INIT_ADMIN_NAME || 'CS Suman Kumar Jha', process.env.INIT_ADMIN_USER.trim().toLowerCase(), auth.hashPassword(process.env.INIT_ADMIN_PASSWORD));
  logger.info({ username: process.env.INIT_ADMIN_USER }, 'created super admin');
}

app.listen(PORT, process.env.HOST || '127.0.0.1', () => logger.info(`NIRC booth app on http://${process.env.HOST || '127.0.0.1'}:${PORT}`));
