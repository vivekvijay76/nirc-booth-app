'use strict';
// Marks members as Voted from the official ICSI "voters who cast their vote" list.
// Matches by Membership No. Members already marked Voted are left exactly as they are. Preference is NOT set
// (the official list does not say how anyone voted). No emails are sent. Rows are tagged vote_source = 'official'.
//
// Usage (from the app folder, with the app's .env):
//   node scripts/import-voted.js <file.xlsx|file.csv>            dry run: counts only, changes nothing
//   node scripts/import-voted.js <file.xlsx|file.csv> --apply    mark the members as Voted
//   node scripts/import-voted.js --undo                          reverse it (only votes still exactly as imported)
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { db, audit } = require('../src/db');
const { readRows, normMembershipNo } = require('../src/importer');

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const undo = args.includes('--undo');
const file = args.find(a => !a.startsWith('--'));

function count(sql, ...p) { return db.prepare(sql).get(...p).n; }

async function main() {
  if (undo) {
    const n = db.prepare(`UPDATE members SET vote_status = 'Not voted', voted_mode = NULL, voted_booth_id = NULL, confirmed_at = NULL,
        vote_source = NULL, updated_at = datetime('now')
      WHERE vote_source = 'official' AND preference IS NULL AND confirmed_by IS NULL
        AND NOT EXISTS (SELECT 1 FROM confirmations c WHERE c.member_id = members.id AND c.undone = 0)`).run().changes;
    audit(null, 'official_voted_undo', { members: n });
    console.log(`Undone: ${n} members set back to Not voted.`);
    return;
  }
  if (!file) { console.error('Usage: node scripts/import-voted.js <file.xlsx|file.csv> [--apply]  |  --undo'); process.exit(1); }

  const rows = await readRows({ originalname: path.basename(file), buffer: fs.readFileSync(file) });
  if (!rows.length) throw new Error('The file has no rows.');
  const key = Object.keys(rows[0]).find(k => k.toLowerCase().replace(/[^a-z]/g, '') === 'membershipno');
  if (!key) throw new Error('No "Membership No" column found. Columns: ' + Object.keys(rows[0]).join(', '));
  const listed = new Set(rows.map(r => normMembershipNo(r[key])).filter(Boolean));

  const members = db.prepare(`SELECT m.id, m.membership_no, m.vote_status, m.booth_id, b.kind AS booth_kind,
      (COALESCE(m.ref1, '') != '' OR COALESCE(m.ref2, '') != '' OR COALESCE(m.ref3, '') != '') AS referenced,
      COALESCE(m.evoting_group, '') != '' AS egroup
    FROM members m LEFT JOIN booths b ON b.id = m.booth_id`).all();
  const onList = members.filter(m => listed.has(normMembershipNo(m.membership_no)));
  const toMark = onList.filter(m => m.vote_status !== 'Voted');
  const votedNotListed = members.filter(m => m.vote_status === 'Voted' && !listed.has(normMembershipNo(m.membership_no)));
  const grp = l => ({ referenced: l.filter(m => m.referenced).length, egroups: l.filter(m => !m.referenced && m.egroup).length,
    others: l.filter(m => !m.referenced && !m.egroup).length, total: l.length });

  console.log(`File: ${rows.length} rows, ${listed.size} membership numbers.`);
  console.log(`Members in the app: ${members.length}. On the list: ${onList.length}.`);
  console.log(`Already Voted (left as they are): ${onList.length - toMark.length}`);
  console.log('To mark Voted:', JSON.stringify(grp(toMark)));
  console.log(`  of which e-voting: ${toMark.filter(m => m.booth_kind === 'evoting').length}, booth: ${toMark.filter(m => m.booth_kind === 'booth').length}, no booth: ${toMark.filter(m => !m.booth_kind).length}`);
  console.log(`Marked Voted in the app but NOT on the official list: ${votedNotListed.length}`);
  if (votedNotListed.length) console.log('  ' + votedNotListed.map(m => m.membership_no).join(', '));

  if (!apply) { console.log('\nDry run: nothing changed. Add --apply to mark them Voted.'); return; }

  const upd = db.prepare(`UPDATE members SET vote_status = 'Voted', voted_mode = ?, voted_booth_id = ?, preference = NULL,
      confirmed_by = NULL, confirmed_at = datetime('now'), vote_source = 'official', updated_at = datetime('now')
    WHERE id = ? AND vote_status = 'Not voted'`);
  let done = 0;
  // Remember who is on the official list (1) or not (0), to find members marked Voted but not on it.
  const flag = db.prepare('UPDATE members SET official_list = ? WHERE id = ?');
  db.transaction(() => {
    for (const m of members) flag.run(listed.has(normMembershipNo(m.membership_no)) ? 1 : 0, m.id);
    for (const m of toMark) {
      const mode = m.booth_kind === 'evoting' ? 'evoting' : m.booth_kind === 'booth' ? 'registered' : null;
      done += upd.run(mode, mode ? m.booth_id : null, m.id).changes;
    }
  })();
  audit(null, 'official_voted_import', { file: path.basename(file), listed: listed.size, marked: done, ...grp(toMark), votedNotListed: votedNotListed.length });
  console.log(`\nApplied: ${done} members marked Voted (source: official ICSI list).`);
  console.log(`Voted now: ${count("SELECT COUNT(*) AS n FROM members WHERE vote_status = 'Voted'")}`);
}

main().catch(e => { console.error('Error:', e.message); process.exit(1); });
