'use strict';
const ExcelJS = require('exceljs');
const { parse } = require('csv-parse/sync');
const { db } = require('./db');

// Header names are matched loosely: lower case, letters and digits only.
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

const MEMBER_FIELDS = {
  membership_no: ['membershipnumber', 'membershipno', 'memno', 'membership', 'membershipnum', 'acsfcsno', 'memberno'],
  name: ['name', 'nameofthemember', 'membername', 'fullname', 'nameofmember'],
  email: ['email', 'emailid', 'emailaddress', 'mail'],
  mobile: ['mobile', 'mobilenumber', 'mobileno', 'phone', 'phonenumber', 'contact', 'contactnumber'],
  city: ['city'],
  state: ['state'],
  pincode: ['pincode', 'pin', 'pinno', 'postalcode', 'zip'],
  booth: ['pollingbooth', 'booth', 'pollingbooths', 'pollingcentre', 'pollingcenter', 'pollingstation', 'boothname'],
  photo_url: ['photo', 'photourl', 'photolink', 'image', 'imageurl', 'picture'],
  voting_mode: ['votingmode', 'mode', 'evoting'],
  support_status: ['supportstatus', 'status', 'commitment'],
  references: ['references', 'reference', 'referencename', 'referencenames', 'referredby'],
};

const BOOTH_FIELDS = {
  name: ['boothname', 'pollingbooth', 'booth', 'name', 'pollingcentre', 'pollingcenter'],
  code: ['boothcode', 'code', 'boothno', 'boothnumber'],
  address: ['address', 'boothaddress', 'venue', 'venueaddress'],
  city: ['city'],
  region: ['region', 'zone', 'delhioutsidedelhi'],
  kind: ['type', 'kind', 'votingmode', 'mode'],
};

const REF_FIELDS = {
  membership_no: MEMBER_FIELDS.membership_no,
  reference: ['reference', 'referencename', 'referenceusername', 'username', 'teammember', 'referredby'],
  relation: ['relation', 'relationship', 'note', 'notes'],
};

async function readRows(file) {
  const name = (file.originalname || '').toLowerCase();
  if (name.endsWith('.csv') || name.endsWith('.txt')) {
    return parse(file.buffer.toString('utf8').replace(/^﻿/, ''), {
      columns: true, skip_empty_lines: true, trim: true, relax_column_count: true,
    });
  }
  if (!name.endsWith('.xlsx')) throw new Error('Please upload an .xlsx or .csv file.');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(file.buffer);
  const ws = wb.worksheets[0];
  if (!ws) return [];
  const cellText = c => {
    const v = c.value;
    if (v == null) return '';
    if (typeof v === 'object') {
      if (v.text) return String(v.text);
      if (v.hyperlink) return String(v.hyperlink);
      if (v.result != null) return String(v.result);
      if (v.richText) return v.richText.map(r => r.text).join('');
    }
    return String(v);
  };
  const headers = [];
  ws.getRow(1).eachCell({ includeEmpty: true }, (c, i) => { headers[i] = cellText(c).trim(); });
  const rows = [];
  ws.eachRow((row, idx) => {
    if (idx === 1) return;
    const obj = {};
    let any = false;
    headers.forEach((h, i) => {
      if (!h) return;
      const t = cellText(row.getCell(i)).trim();
      if (t) any = true;
      obj[h] = t;
    });
    if (any) rows.push(obj);
  });
  return rows;
}

function mapColumns(sampleRow, spec) {
  const map = {};
  const keys = Object.keys(sampleRow || {});
  for (const [field, aliases] of Object.entries(spec)) {
    const hit = keys.find(k => aliases.includes(norm(k)));
    if (hit) map[field] = hit;
  }
  return map;
}

const regionFor = city => (/delhi/i.test(city || '') ? 'Delhi' : 'Outside Delhi');
const cleanMobile = m => String(m || '').replace(/[^\d+]/g, '');

function findOrCreateBooth(name, city) {
  const n = String(name || '').trim();
  if (!n) return null;
  const hit = db.prepare('SELECT id FROM booths WHERE name = ?').get(n);
  if (hit) return hit.id;
  return db.prepare('INSERT INTO booths (name, city, region, kind) VALUES (?,?,?,?)')
    .run(n, city || null, regionFor(city), 'booth').lastInsertRowid;
}

function evotingGroupFor(city) {
  const c = String(city || '').trim() || 'Unknown city';
  const name = `E-voting: ${c}`;
  const hit = db.prepare('SELECT id FROM booths WHERE name = ?').get(name);
  if (hit) return hit.id;
  return db.prepare('INSERT INTO booths (name, city, region, kind, address) VALUES (?,?,?,?,?)')
    .run(name, c, regionFor(c), 'evoting', 'Online e-voting').lastInsertRowid;
}

function findUserByRef(ref) {
  const r = String(ref || '').trim();
  if (!r) return null;
  return db.prepare('SELECT id FROM users WHERE username = ? OR name = ? COLLATE NOCASE').get(r, r);
}

const SUPPORT = ['Committed', 'Leaning', 'Unknown', 'Not with us'];

function importMembers(rows) {
  if (!rows.length) return { error: 'The file has no data rows.' };
  const col = mapColumns(rows[0], MEMBER_FIELDS);
  if (!col.membership_no || !col.name) {
    return { error: 'Could not find the Membership number and Name columns. Check the header row.', found: Object.keys(rows[0]) };
  }
  const stats = { created: 0, updated: 0, skipped: 0, refsAdded: 0, unknownRefs: [] };
  const sel = db.prepare('SELECT id FROM members WHERE membership_no = ?');
  const ins = db.prepare(`INSERT INTO members (membership_no, name, email, mobile, city, state, pincode, booth_id, photo_url, support_status)
    VALUES (@membership_no,@name,@email,@mobile,@city,@state,@pincode,@booth_id,@photo_url,@support_status)`);
  const upd = db.prepare(`UPDATE members SET name=@name, email=@email, mobile=@mobile, city=@city, state=@state, pincode=@pincode,
    booth_id=@booth_id, photo_url=@photo_url, support_status=COALESCE(@support_status_upd, support_status), updated_at=datetime('now') WHERE id=@id`);
  const addRef = db.prepare('INSERT OR IGNORE INTO member_references (member_id, user_id) VALUES (?,?)');
  const g = (r, f) => (col[f] ? String(r[col[f]] || '').trim() : '');

  db.transaction(() => {
    for (const r of rows) {
      const membership_no = g(r, 'membership_no');
      const name = g(r, 'name');
      if (!membership_no || !name) { stats.skipped++; continue; }
      const city = g(r, 'city');
      const mode = norm(g(r, 'voting_mode'));
      const booth_id = (mode === 'evoting' || mode === 'online' || mode === 'yes')
        ? evotingGroupFor(city) : findOrCreateBooth(g(r, 'booth'), city);
      const statusRaw = g(r, 'support_status');
      const status = SUPPORT.find(s => norm(s) === norm(statusRaw)) || null;
      const data = {
        membership_no, name, email: g(r, 'email') || null, mobile: cleanMobile(g(r, 'mobile')) || null,
        city: city || null, state: g(r, 'state') || null, pincode: g(r, 'pincode') || null,
        booth_id, photo_url: g(r, 'photo_url') || null,
        support_status: status || 'Unknown', support_status_upd: status,
      };
      const existing = sel.get(membership_no);
      let memberId;
      if (existing) { upd.run({ ...data, id: existing.id }); memberId = existing.id; stats.updated++; }
      else { memberId = ins.run(data).lastInsertRowid; stats.created++; }
      const refs = g(r, 'references');
      if (refs) {
        for (const ref of refs.split(/[,;/]/)) {
          const u = findUserByRef(ref);
          if (u) { stats.refsAdded += addRef.run(memberId, u.id).changes; }
          else if (ref.trim() && !stats.unknownRefs.includes(ref.trim())) stats.unknownRefs.push(ref.trim());
        }
      }
    }
  })();
  return { ok: true, columns: col, ...stats };
}

function importBooths(rows) {
  if (!rows.length) return { error: 'The file has no data rows.' };
  const col = mapColumns(rows[0], BOOTH_FIELDS);
  if (!col.name) return { error: 'Could not find a Booth name column.', found: Object.keys(rows[0]) };
  const stats = { created: 0, updated: 0, skipped: 0 };
  const g = (r, f) => (col[f] ? String(r[col[f]] || '').trim() : '');
  db.transaction(() => {
    for (const r of rows) {
      const name = g(r, 'name');
      if (!name) { stats.skipped++; continue; }
      const city = g(r, 'city') || null;
      const regionRaw = norm(g(r, 'region'));
      const region = regionRaw ? (regionRaw === 'delhi' ? 'Delhi' : 'Outside Delhi') : regionFor(city);
      const kind = ['evoting', 'online', 'e'].includes(norm(g(r, 'kind'))) ? 'evoting' : 'booth';
      const hit = db.prepare('SELECT id FROM booths WHERE name = ?').get(name);
      if (hit) {
        db.prepare(`UPDATE booths SET code=COALESCE(?,code), address=COALESCE(?,address), city=COALESCE(?,city), region=?, kind=? WHERE id=?`)
          .run(g(r, 'code') || null, g(r, 'address') || null, city, region, kind, hit.id);
        stats.updated++;
      } else {
        db.prepare('INSERT INTO booths (name, code, address, city, region, kind) VALUES (?,?,?,?,?,?)')
          .run(name, g(r, 'code') || null, g(r, 'address') || null, city, region, kind);
        stats.created++;
      }
    }
  })();
  return { ok: true, columns: col, ...stats };
}

function importReferences(rows) {
  if (!rows.length) return { error: 'The file has no data rows.' };
  const col = mapColumns(rows[0], REF_FIELDS);
  if (!col.membership_no || !col.reference) {
    return { error: 'Could not find the Membership number and Reference columns.', found: Object.keys(rows[0]) };
  }
  const stats = { added: 0, updated: 0, skipped: 0, unknownMembers: 0, unknownRefs: [] };
  const g = (r, f) => (col[f] ? String(r[col[f]] || '').trim() : '');
  db.transaction(() => {
    for (const r of rows) {
      const m = db.prepare('SELECT id FROM members WHERE membership_no = ?').get(g(r, 'membership_no'));
      if (!m) { stats.unknownMembers++; continue; }
      for (const ref of g(r, 'reference').split(/[,;/]/)) {
        if (!ref.trim()) continue;
        const u = findUserByRef(ref);
        if (!u) { if (!stats.unknownRefs.includes(ref.trim())) stats.unknownRefs.push(ref.trim()); continue; }
        const res = db.prepare(`INSERT INTO member_references (member_id, user_id, relation) VALUES (?,?,?)
          ON CONFLICT(member_id, user_id) DO UPDATE SET relation = COALESCE(excluded.relation, relation)`)
          .run(m.id, u.id, g(r, 'relation') || null);
        if (res.changes) stats.added++;
      }
    }
  })();
  return { ok: true, columns: col, ...stats };
}

module.exports = { readRows, importMembers, importBooths, importReferences, evotingGroupFor, regionFor };
