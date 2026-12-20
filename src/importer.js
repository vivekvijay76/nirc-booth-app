'use strict';
const ExcelJS = require('exceljs');
const { parse } = require('csv-parse/sync');
const { db, EVOTING_GROUPS, isEvotingGroup } = require('./db');

// Header names are matched loosely: lower case, letters and digits only.
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

const MEMBER_FIELDS = {
  membership_no: ['membershipno', 'membershipnumber', 'membershipnum', 'memno', 'membership', 'acsfcsno'],
  name: ['name', 'nameofthemember', 'membername', 'fullname', 'nameofmember'],
  email: ['email', 'emailid', 'emailaddress', 'mail'],
  category: ['acsfcs', 'acsorfcs', 'category', 'membershiptype', 'membertype'],
  member_no: ['memberno', 'membernumber', 'membernum'],
  in_practice: ['inpractice', 'practice', 'practicestatus', 'cp', 'cop'],
  designation: ['designationorganisationaddress', 'designationorganizationaddress', 'designationorganisation', 'designationorganization',
    'designation', 'organisation', 'organization', 'address'],
  mobile: ['mobile', 'mobilenumber', 'mobileno', 'phone', 'phonenumber', 'contact', 'contactnumber'],
  city: ['city'],
  state: ['state'],
  pincode: ['pincode', 'pin', 'pinno', 'postalcode', 'zip'],
  booth_venue: ['boothvenue', 'venue'],
  booth: ['boothno', 'boothnumber', 'boothnum', 'boothcode', 'pollingbooth', 'booth', 'pollingbooths', 'pollingboothno', 'pollingcentre', 'pollingcenter', 'pollingstation', 'boothname'],
  photo_url: ['memberphotosurl', 'memberphotourl', 'memberphotos', 'memberphoto', 'memberphotolink', 'photosurl', 'photos',
    'photo', 'photourl', 'photolink', 'image', 'imageurl', 'picture'],
  voting_mode: ['votingmode', 'mode', 'evoting'],
  support_status: ['supportstatus', 'status', 'commitment'],
  ref1: ['reference1', 'ref1', 'referencename1', 'reference1name', 'firstreference'],
  ref2: ['reference2', 'ref2', 'referencename2', 'reference2name', 'secondreference'],
  ref3: ['reference3', 'ref3', 'referencename3', 'reference3name', 'thirdreference'],
  references: ['references', 'reference', 'referencename', 'referencenames', 'referredby'],
};

const BOOTH_FIELDS = {
  code: ['boothno', 'boothnumber', 'boothnum', 'boothcode', 'code'],
  venue: ['venue', 'venuename', 'boothname', 'pollingbooth', 'pollingcentre', 'pollingcenter', 'name'],
  address: ['address', 'boothaddress', 'venueaddress'],
  city: ['city'],
  state: ['state'],
  pincode: ['pin', 'pincode', 'pinno', 'postalcode', 'zip'],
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

// Aliases are tried in order, so the first one listed wins when a file has several similar headings.
function mapColumns(sampleRow, spec) {
  const map = {};
  const keys = Object.keys(sampleRow || {});
  const used = new Set();
  for (const [field, aliases] of Object.entries(spec)) {
    for (const a of aliases) {
      const hit = keys.find(k => norm(k) === a && !used.has(k));
      if (hit) { map[field] = hit; used.add(hit); break; }
    }
  }
  return map;
}

// Membership No. is the unique key. Written one standard way so "acs 12345", "ACS12345", "A-012345" all become "ACS-12345".
function normMembershipNo(v) {
  const s = String(v || '').replace(/\s+/g, ' ').trim().toUpperCase();
  if (!s) return '';
  const m = s.match(/^(ACS|FCS|A|F)\s*[-./]?\s*0*(\d+)$/);
  if (m) return `${m[1].length === 1 ? m[1] + 'CS' : m[1]}-${m[2]}`;
  return s;
}

const regionFor = city => (/delhi/i.test(city || '') ? 'Delhi' : 'Outside Delhi');
const cleanMobile = m => String(m || '').replace(/[^\d+]/g, '');

// Display label for a polling booth, e.g. "Booth 12 — ICSI House".
function boothName(code, venue) {
  const c = String(code || '').trim(), v = String(venue || '').trim();
  return c ? `Booth ${c}${v ? ' — ' + v : ''}` : v;
}

// Look up a member's booth by Booth No. (the unique key); falls back to the full booth label or a unique venue.
function findBooth(value) {
  const v = String(value || '').trim();
  if (!v) return null;
  const byCode = db.prepare('SELECT id FROM booths WHERE code = ? COLLATE NOCASE').get(v);
  if (byCode) return byCode.id;
  const byName = db.prepare('SELECT id FROM booths WHERE name = ?').get(v);
  if (byName) return byName.id;
  const byVenue = db.prepare('SELECT id FROM booths WHERE venue = ? COLLATE NOCASE').all(v);
  return byVenue.length === 1 ? byVenue[0].id : null;
}

function evotingGroupFor(city) {
  const c = String(city || '').trim() || 'Unknown city';
  const name = `E-voting: ${c}`;
  const hit = db.prepare('SELECT id FROM booths WHERE name = ?').get(name);
  if (hit) return hit.id;
  return db.prepare('INSERT INTO booths (name, city, region, kind, address) VALUES (?,?,?,?,?)')
    .run(name, c, regionFor(c), 'evoting', 'Online e-voting').lastInsertRowid;
}

// A reference can be a team member's username, full name (with or without a leading "CS") or mobile number.
function findUserByRef(ref) {
  const r = String(ref || '').replace(/\s+/g, ' ').trim();
  if (!r) return null;
  const byName = db.prepare(`SELECT id FROM users WHERE username = ? OR name = ? COLLATE NOCASE
      OR REPLACE(name, 'CS ', '') = ? COLLATE NOCASE`).get(r, r, r.replace(/^CS\.?\s+/i, ''));
  if (byName) return byName;
  const digits = r.replace(/\D/g, '');
  if (digits.length >= 10) {
    const last10 = digits.slice(-10);
    return db.prepare(`SELECT id FROM users WHERE mobile IS NOT NULL AND
      SUBSTR(REPLACE(REPLACE(REPLACE(mobile, '+', ''), ' ', ''), '-', ''), -10) = ?`).get(last10) || null;
  }
  return null;
}

// "Others" (or blank / NA) in a Reference column means no named reference: the member goes to the general list.
const NO_REF = new Set(['', 'other', 'others', 'na', 'n/a', 'none', 'nil', '-', '--', '0']);
// Spelling variants of the same reference, merged on import (lower case -> name to keep).
const REF_SAME_AS = { 'kuldeep jee': 'Kuldeep Ji' };
const cleanRef = v => {
  const s = String(v || '').replace(/\s+/g, ' ').trim();
  if (NO_REF.has(s.toLowerCase())) return null;
  return REF_SAME_AS[s.toLowerCase()] || s;
};

const SUPPORT = ['Committed', 'Leaning', 'Unknown', 'Not with us', 'Wrong number'];

function importMembers(rows) {
  if (!rows.length) return { error: 'The file has no data rows.' };
  const col = mapColumns(rows[0], MEMBER_FIELDS);
  if ((!col.membership_no && !col.member_no) || !col.name) {
    return { error: 'Could not find the Membership number and Name columns. Check the header row.', found: Object.keys(rows[0]) };
  }
  const stats = { created: 0, updated: 0, skipped: 0, refsAdded: 0, noBooth: 0, duplicates: 0, unknownRefs: [], unknownBooths: [], duplicateNos: [] };
  const seen = new Set();
  const sel = db.prepare('SELECT id FROM members WHERE membership_no = ?');
  const ins = db.prepare(`INSERT INTO members (membership_no, name, email, mobile, city, state, pincode, booth_id, photo_url, support_status,
      category, member_no, in_practice, designation, ref1, ref2, ref3, evoting_group)
    VALUES (@membership_no,@name,@email,@mobile,@city,@state,@pincode,@booth_id,@photo_url,@support_status,
      @category,@member_no,@in_practice,@designation,@ref1,@ref2,@ref3,@evoting_group)`);
  const hasRefCols = col.ref1 || col.ref2 || col.ref3 || col.references ? 1 : 0;
  const upd = db.prepare(`UPDATE members SET name=@name, email=@email, mobile=@mobile, city=@city, state=@state, pincode=@pincode,
    category=@category, member_no=@member_no, in_practice=@in_practice, designation=@designation,
    ref1=CASE WHEN @hasRefCols THEN @ref1 ELSE ref1 END, ref2=CASE WHEN @hasRefCols THEN @ref2 ELSE ref2 END,
    ref3=CASE WHEN @hasRefCols THEN @ref3 ELSE ref3 END, evoting_group=CASE WHEN @hasRefCols THEN @evoting_group ELSE evoting_group END,
    booth_id=@booth_id, photo_url=@photo_url, support_status=COALESCE(@support_status_upd, support_status), updated_at=datetime('now') WHERE id=@id`);
  const addRef = db.prepare('INSERT OR IGNORE INTO member_references (member_id, user_id) VALUES (?,?)');
  const g = (r, f) => (col[f] ? String(r[col[f]] || '').trim() : '');

  db.transaction(() => {
    for (const r of rows) {
      const category = g(r, 'category'), member_no = g(r, 'member_no');
      const membership_no = normMembershipNo(g(r, 'membership_no') || (member_no ? `${category ? category + ' ' : ''}${member_no}` : ''));
      const name = g(r, 'name');
      if (!membership_no || !name) { stats.skipped++; continue; }
      // The same Membership No. twice in one file: keep the first row, list the repeat.
      if (seen.has(membership_no)) { stats.duplicates++; stats.duplicateNos.push(membership_no); continue; }
      seen.add(membership_no);
      const city = g(r, 'city');
      const mode = norm(g(r, 'voting_mode'));
      let booth_id;
      if (mode.includes('evoting') || ['online', 'remote', 'yes', 'e'].includes(mode)) booth_id = evotingGroupFor(city);
      else {
        const boothVal = g(r, 'booth') || g(r, 'booth_venue');
        booth_id = findBooth(g(r, 'booth')) || findBooth(g(r, 'booth_venue'));
        if (!booth_id && boothVal) {
          stats.noBooth++;
          if (!stats.unknownBooths.includes(boothVal)) stats.unknownBooths.push(boothVal);
        }
      }
      const statusRaw = g(r, 'support_status');
      const status = SUPPORT.find(s => norm(s) === norm(statusRaw)) || null;
      const data = {
        membership_no, name, email: g(r, 'email') || null, mobile: cleanMobile(g(r, 'mobile')) || null,
        city: city || null, state: g(r, 'state') || null, pincode: g(r, 'pincode') || null,
        booth_id, photo_url: g(r, 'photo_url') || null,
        category: category || null, member_no: member_no || null,
        in_practice: g(r, 'in_practice') || null, designation: g(r, 'designation') || null,
        ...(() => {
          const named = [...new Set(['ref1', 'ref2', 'ref3', 'references']
            .flatMap(f => g(r, f).split(/[,;]/)).map(cleanRef).filter(Boolean))];
          // E-voting outreach groups (Sonipat, Remote E-Voting, …) are not references: keep them apart.
          const grp = named.find(isEvotingGroup);
          const real = named.filter(x => !isEvotingGroup(x));
          return { ref1: real[0] || null, ref2: real[1] || null, ref3: real.slice(2).join(', ') || null,
            evoting_group: grp ? EVOTING_GROUPS.find(x => x.toLowerCase() === grp.trim().toLowerCase()) : null, hasRefCols };
        })(),
        support_status: status || 'Unknown', support_status_upd: status,
      };
      const existing = sel.get(membership_no);
      let memberId;
      if (existing) { upd.run({ ...data, id: existing.id }); memberId = existing.id; stats.updated++; }
      else { memberId = ins.run(data).lastInsertRowid; stats.created++; }
      const refs = ['ref1', 'ref2', 'ref3', 'references'].map(f => g(r, f)).filter(Boolean).join(',');
      if (refs) {
        for (const ref of refs.split(/[,;/]/)) {
          if (!cleanRef(ref) || isEvotingGroup(ref)) continue;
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
  if (!col.code) return { error: 'Could not find the Booth No. column.', found: Object.keys(rows[0]) };
  const stats = { created: 0, updated: 0, skipped: 0, remoteSkipped: 0, duplicateBoothNos: [] };
  const g = (r, f) => (col[f] ? String(r[col[f]] || '').trim() : '');
  const seen = new Set();
  db.transaction(() => {
    for (const r of rows) {
      const code = g(r, 'code');
      if (!code) { stats.skipped++; continue; }
      // "Remote" is not a polling booth (no voters are registered there): leave it out.
      if (norm(code) === 'remote' || norm(g(r, 'venue')) === 'remote') { stats.remoteSkipped++; continue; }
      if (seen.has(code.toLowerCase())) { stats.skipped++; stats.duplicateBoothNos.push(code); continue; }
      seen.add(code.toLowerCase());
      const venue = g(r, 'venue') || null;
      const city = g(r, 'city') || null;
      const state = g(r, 'state') || null;
      const regionRaw = norm(g(r, 'region'));
      const regionGiven = regionRaw ? (regionRaw === 'delhi' ? 'Delhi' : 'Outside Delhi') : null;
      const kindRaw = norm(g(r, 'kind'));
      const kind = kindRaw ? (['evoting', 'online', 'e'].includes(kindRaw) ? 'evoting' : 'booth') : null;
      const d = { code, venue, name: boothName(code, venue), address: g(r, 'address') || null, city, state,
        pincode: g(r, 'pincode') || null, region: regionGiven || regionFor(`${city || ''} ${state || ''}`), kind: kind || 'booth',
        regionGiven, kindGiven: kind };
      const hit = db.prepare('SELECT id FROM booths WHERE code = ? COLLATE NOCASE').get(code);
      if (hit) {
        db.prepare(`UPDATE booths SET venue=COALESCE(@venue,venue), address=COALESCE(@address,address), city=COALESCE(@city,city),
          state=COALESCE(@state,state), pincode=COALESCE(@pincode,pincode), kind=COALESCE(@kindGiven,kind) WHERE id=@id`).run({ ...d, id: hit.id });
        const cur = db.prepare('SELECT venue, city, state FROM booths WHERE id = ?').get(hit.id);
        db.prepare('UPDATE booths SET name = ?, region = ? WHERE id = ?')
          .run(boothName(code, cur.venue), regionGiven || regionFor(`${cur.city || ''} ${cur.state || ''}`), hit.id);
        stats.updated++;
      } else {
        const { regionGiven: _r, kindGiven: _k, ...row } = d;
        db.prepare(`INSERT INTO booths (name, code, venue, address, city, state, pincode, region, kind)
          VALUES (@name,@code,@venue,@address,@city,@state,@pincode,@region,@kind)`).run(row);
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
      const m = db.prepare('SELECT id FROM members WHERE membership_no = ?').get(normMembershipNo(g(r, 'membership_no')));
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

module.exports = { normMembershipNo, readRows, importMembers, importBooths, importReferences, evotingGroupFor, regionFor, boothName };
