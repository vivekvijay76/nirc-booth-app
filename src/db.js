'use strict';
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { logger } = require('./logger');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'app.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  mobile TEXT,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('super_admin','admin','team')),
  target INTEGER DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen TEXT NOT NULL DEFAULT (datetime('now'))
);

-- A "booth" is either a physical polling booth or an e-voting city group.
CREATE TABLE IF NOT EXISTS booths (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  code TEXT,
  address TEXT,
  city TEXT,
  region TEXT NOT NULL DEFAULT 'Delhi' CHECK (region IN ('Delhi','Outside Delhi')),
  kind TEXT NOT NULL DEFAULT 'booth' CHECK (kind IN ('booth','evoting'))
);

CREATE TABLE IF NOT EXISTS booth_assignments (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  booth_id INTEGER NOT NULL REFERENCES booths(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, booth_id)
);

CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY,
  membership_no TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  email TEXT,
  mobile TEXT,
  city TEXT,
  state TEXT,
  pincode TEXT,
  booth_id INTEGER REFERENCES booths(id) ON DELETE SET NULL,
  photo_url TEXT,
  support_status TEXT NOT NULL DEFAULT 'Unknown'
    CHECK (support_status IN ('Committed','Leaning','Unknown','Not with us','Wrong number')),
  vote_status TEXT NOT NULL DEFAULT 'Not voted' CHECK (vote_status IN ('Not voted','Voted')),
  voted_mode TEXT CHECK (voted_mode IN ('registered','other','evoting')),
  voted_booth_id INTEGER REFERENCES booths(id) ON DELETE SET NULL,
  preference INTEGER CHECK (preference BETWEEN 0 AND 5), -- 0 = not disclosed
  confirmed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  confirmed_at TEXT,
  opted_out INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_members_booth ON members(booth_id);
CREATE INDEX IF NOT EXISTS idx_members_status ON members(support_status, vote_status);

CREATE TABLE IF NOT EXISTS member_references (
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  relation TEXT,
  PRIMARY KEY (member_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_refs_user ON member_references(user_id);

-- Reference lists a team login follows: every member whose Reference 1-3 is one of these names.
CREATE TABLE IF NOT EXISTS user_ref_names (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ref_name TEXT NOT NULL COLLATE NOCASE,
  PRIMARY KEY (user_id, ref_name)
);

CREATE TABLE IF NOT EXISTS confirmations (
  id INTEGER PRIMARY KEY,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  voted_mode TEXT NOT NULL,
  booth_id INTEGER REFERENCES booths(id) ON DELETE SET NULL,
  preference INTEGER,
  is_primary INTEGER NOT NULL DEFAULT 0,
  undone INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_conf_member ON confirmations(member_id);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS email_sends (
  id INTEGER PRIMARY KEY,
  member_id INTEGER REFERENCES members(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  template_key TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  ok INTEGER NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS email_sends_key ON email_sends (template_key, email);

CREATE TABLE IF NOT EXISTS contact_log (
  id INTEGER PRIMARY KEY,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  channel TEXT NOT NULL CHECK (channel IN ('call','whatsapp','email')),
  purpose TEXT NOT NULL DEFAULT 'reminder',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS templates (
  key TEXT NOT NULL,
  lang TEXT NOT NULL CHECK (lang IN ('en','hi')),
  subject TEXT,
  body TEXT NOT NULL,
  PRIMARY KEY (key, lang)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  user_id INTEGER,
  action TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// Booth master: Booth No. (code) is the unique key; Venue, Address, City, State, PIN.
// "name" is the display label, built as "Booth <No> — <Venue>" (e-voting groups keep their own name).
{
  const cols = db.prepare('PRAGMA table_info(booths)').all().map(c => c.name);
  for (const c of ['venue', 'state', 'pincode']) if (!cols.includes(c)) db.exec(`ALTER TABLE booths ADD COLUMN ${c} TEXT`);
  db.exec(`UPDATE booths SET code = NULLIF(TRIM(code), '') WHERE code IS NOT NULL AND TRIM(code) != code OR code = ''`);
  try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_booths_code ON booths(code COLLATE NOCASE)'); }
  catch (e) { logger.error({ err: e }, 'Booth No. is not unique in existing data; fix duplicates in Booths'); }
}

// Member list extras: ACS/FCS, Member No., In Practice, Designation / Organisation / Address.
{
  const cols = db.prepare('PRAGMA table_info(members)').all().map(c => c.name);
  for (const c of ['category', 'member_no', 'in_practice', 'designation', 'ref1', 'ref2', 'ref3', 'evoting_group', 'vote_source']) if (!cols.includes(c)) db.exec(`ALTER TABLE members ADD COLUMN ${c} TEXT`);
  if (!cols.includes('official_list')) db.exec('ALTER TABLE members ADD COLUMN official_list INTEGER'); // 1 = on the ICSI list of voters, 0 = not
}
// Support status "Wrong number": SQLite can't change a CHECK rule in place, so rebuild members once
// (same columns and rows, indexes recreated) with the new value allowed.
{
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'members'").get();
  if (row && !row.sql.includes("'Wrong number'")) {
    const newSql = row.sql
      .replace(/'Not with us'\s*\)/, "'Not with us','Wrong number')")
      .replace(/^CREATE TABLE\s+("?)members\1/i, 'CREATE TABLE members_new');
    if (!newSql.includes("'Wrong number'") || !newSql.startsWith('CREATE TABLE members_new')) throw new Error('Could not prepare the members table update.');
    const extras = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = 'members' AND type IN ('index', 'trigger') AND sql IS NOT NULL").all();
    const before = db.prepare('SELECT COUNT(*) AS n FROM members').get().n;
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(newSql);
        db.exec('INSERT INTO members_new SELECT * FROM members');
        db.exec('DROP TABLE members');
        db.exec('ALTER TABLE members_new RENAME TO members');
        for (const x of extras) db.exec(x.sql);
        const after = db.prepare('SELECT COUNT(*) AS n FROM members').get().n;
        if (after !== before) throw new Error(`members count changed ${before} -> ${after}`);
        if (db.pragma('foreign_key_check').length) throw new Error('foreign key check failed');
      })();
      logger.info({ members: before }, 'Members table updated: support status "Wrong number" allowed');
    } finally { db.pragma('foreign_keys = ON'); }
  }
}
// Usernames are kept in small letters (login ignores capitals anyway).
try { db.exec('UPDATE users SET username = LOWER(TRIM(username)) WHERE username COLLATE BINARY != LOWER(TRIM(username))'); }
catch (e) { logger.error({ err: e }, 'Could not convert usernames to small letters (two logins differ only by spaces?)'); }

// Reference 1-3 as written in the member list ("Others" is stored as empty = general list).
const hasRef = a => `(COALESCE(${a}.ref1, '') != '' OR COALESCE(${a}.ref2, '') != '' OR COALESCE(${a}.ref3, '') != '')`;
const HAS_REF = hasRef('m');
// A user's reference voters (members aliased m): tagged to them one by one, or on one of their reference lists.
// `u` is the SQL for the user id, e.g. '@uid' or 'u.id'.
const myRefs = u => `(m.id IN (SELECT member_id FROM member_references WHERE user_id = ${u})
  OR EXISTS (SELECT 1 FROM user_ref_names n WHERE n.user_id = ${u} AND n.ref_name IN (TRIM(m.ref1), TRIM(m.ref2), TRIM(m.ref3))))`;
// The same, for all users at once as (user_id, member_id) pairs: one pass over members, for counts and the leaderboard.
const REF_PAIRS = `SELECT user_id, member_id FROM member_references
  UNION SELECT n.user_id, m.id FROM members m JOIN user_ref_names n ON n.ref_name = TRIM(m.ref1)
  UNION SELECT n.user_id, m.id FROM members m JOIN user_ref_names n ON n.ref_name = TRIM(m.ref2)
  UNION SELECT n.user_id, m.id FROM members m JOIN user_ref_names n ON n.ref_name = TRIM(m.ref3)`;
// Polling day: every polling booth votes on 17 or 18 Dec; e-voting groups use the e-voting window.
const pollDay = b => `(CASE WHEN ${b}.id IS NULL THEN NULL WHEN ${b}.kind = 'evoting' THEN 'evoting' ELSE '17-18' END)`;
const POLL_DATE_TEXT = { '17-18': '17 or 18 Dec', evoting: 'the e-voting window' };

// Default message templates (editable by admins in the app).
const seedTpl = db.prepare('INSERT OR IGNORE INTO templates (key, lang, subject, body) VALUES (?,?,?,?)');
seedTpl.run('reminder_whatsapp', 'en', null,
  'Dear {name}, this is {sender} from CS Jha Suman Kumar\'s team. A gentle reminder to cast your vote on {poll_date} (8 AM to 8 PM) at {booth}, {booth_address}. Your 1st preference to Ballot No. 9 matters. Thank you!');
seedTpl.run('reminder_whatsapp', 'hi', null,
  'नमस्ते {name} जी, मैं {sender}, CS झा सुमन कुमार की टीम से। कृपया {poll_date} को (सुबह 8 से रात 8 बजे तक) {booth}, {booth_address} पर अपना वोट अवश्य डालें। बैलेट नंबर 9 को आपकी पहली वरीयता महत्वपूर्ण है। धन्यवाद!');
seedTpl.run('reminder_evoting_whatsapp', 'en', null,
  'Dear {name}, this is {sender} from CS Jha Suman Kumar\'s team. A gentle reminder to cast your e-vote before the window closes. Your 1st preference to Ballot No. 9 matters. Thank you!');
seedTpl.run('reminder_evoting_whatsapp', 'hi', null,
  'नमस्ते {name} जी, मैं {sender}, CS झा सुमन कुमार की टीम से। कृपया समय रहते अपना ई-वोट अवश्य डालें। बैलेट नंबर 9 को आपकी पहली वरीयता महत्वपूर्ण है। धन्यवाद!');
seedTpl.run('thankyou_whatsapp', 'en', null,
  'Dear {name}, thank you for voting today. Your support means a great deal to CS Jha Suman Kumar and the whole team. — {sender}');
seedTpl.run('thankyou_whatsapp', 'hi', null,
  'नमस्ते {name} जी, आज मतदान करने के लिए हार्दिक धन्यवाद। आपका समर्थन CS झा सुमन कुमार और पूरी टीम के लिए बहुत मायने रखता है। — {sender}');
seedTpl.run('reminder_email', 'en', 'A gentle reminder from CS Jha Suman Kumar\'s team',
  'Dear {name},\n\nA gentle reminder to cast your vote on {poll_date} (8 AM to 8 PM) at {booth}, {booth_address}.\n\nWarm regards,\n{sender}\nTeam CS Jha Suman Kumar');
seedTpl.run('thankyou_email', 'en', 'Thank you, {name}',
  'Dear {name},\n\nThank you for taking the time to vote today. Your support means a great deal to CS Jha Suman Kumar and the whole team.\n\nProfession First. Always.\n\nWarm regards,\nTeam CS Jha Suman Kumar');
seedTpl.run('gratitude_email', 'en', 'Heartfelt Thanks for Your Support and Trust',
  'Dear Professional Colleagues,\n\nAs the voting concludes, I extend my heartfelt gratitude to all of you who have supported me, reposed your faith in me and stood by me throughout this election journey.\n\nYour encouragement, goodwill and constructive support have further strengthened my commitment to serving our esteemed profession.\n\nWith your blessings, if elected, I shall endeavour to live up to your expectations and work with utmost dedication, sincerity and inclusiveness for the advancement of our profession and the collective interests of our members.\n\nIrrespective of the election outcome, my commitment to the profession and its members shall remain unwavering.\n\nI look forward to your continued guidance, constructive suggestions and support.\n\nWith warm regards and gratitude,\nCS Suman');

// Small key/value settings (e.g. auto_email = '1' / '0').
function getSetting(key, dflt) { const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key); return r ? r.value : dflt; }
function setSetting(key, value) { db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value)); }

// E-voting outreach groups. These were entered as "references" but are really groups of e-voting members
// the team followed up. They live in members.evoting_group, not in Reference 1-3, so they don't count as
// references. Any of these names found in Reference 1-3 (old data, an edit) is moved there at start-up.
const EVOTING_GROUPS = ['Sonipat', 'Hapur', 'Modinagar', 'Muradnagar', 'Pilkhuwa', 'Remote E-Voting'];
const isEvotingGroup = name => EVOTING_GROUPS.some(g => g.toLowerCase() === String(name || '').trim().toLowerCase());
{
  const list = JSON.stringify(EVOTING_GROUPS);
  const inG = c => `(SELECT value FROM json_each('${list.replace(/'/g, "''")}') WHERE value = TRIM(${c}) COLLATE NOCASE)`;
  const moved = db.transaction(() => {
    let n = 0;
    for (const c of ['ref1', 'ref2', 'ref3']) {
      n += db.prepare(`UPDATE members SET evoting_group = COALESCE(evoting_group, ${inG(c)}), ${c} = NULL WHERE ${inG(c)} IS NOT NULL`).run().changes;
    }
    if (n) {
      // Close the gaps so the remaining references stay in Reference 1, 2, 3 order.
      db.prepare(`UPDATE members SET ref1 = COALESCE(ref1, ref2, ref3),
          ref2 = CASE WHEN ref1 IS NULL THEN (CASE WHEN ref2 IS NULL THEN NULL ELSE ref3 END) ELSE COALESCE(ref2, ref3) END,
          ref3 = CASE WHEN ref1 IS NULL OR ref2 IS NULL THEN NULL ELSE ref3 END
        WHERE (ref1 IS NULL AND (ref2 IS NOT NULL OR ref3 IS NOT NULL)) OR (ref2 IS NULL AND ref3 IS NOT NULL)`).run();
    }
    return n;
  })();
  if (moved) logger.info({ moved }, 'E-voting group names moved out of Reference 1-3');
}

function audit(userId, action, detail) {
  db.prepare('INSERT INTO audit_log (user_id, action, detail) VALUES (?,?,?)')
    .run(userId || null, action, detail ? JSON.stringify(detail) : null);
}

module.exports = { db, audit, getSetting, setSetting, EVOTING_GROUPS, isEvotingGroup, DATA_DIR, HAS_REF, hasRef, myRefs, REF_PAIRS, pollDay, POLL_DATE_TEXT };
