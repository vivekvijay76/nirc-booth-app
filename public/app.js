/* Team Suman · NIRC 2026 — booth and e-voting management (front end, no build step) */
'use strict';

const S = { me: null, templates: [], booths: null, users: null, lang: localStorage.getItem('lang') || 'en', es: null };
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const app = $('#app');

// ---------- utilities ----------
const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
const n = v => Number(v || 0);
const initials = name => String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();
const fmtTime = s => { if (!s) return ''; const d = new Date(s.replace(' ', 'T') + 'Z'); return d.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); };
const PREF_LABEL = p => (p == null || p === -1 ? 'Not recorded' : p === 0 ? 'Not disclosed' : `${p}${['', 'st', 'nd', 'rd', 'th', 'th'][p]} pref`);
const MODE_LABEL = { registered: 'Registered booth', other: 'Other booth', evoting: 'E-voting' };

function toast(msg, err) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (err ? ' err' : '');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), 3800);
}
function modal(html) { $('#modal-card').innerHTML = html; $('#modal').classList.remove('hidden'); return $('#modal-card'); }
function closeModal() { $('#modal').classList.add('hidden'); $('#modal-card').innerHTML = ''; }
$('#modal').addEventListener('click', e => { if (e.target.id === 'modal' || e.target.closest('[data-close]')) closeModal(); });

async function api(path, opts = {}) {
  const o = { method: opts.method || 'GET', headers: {}, credentials: 'same-origin' };
  if (opts.body instanceof FormData) o.body = opts.body;
  else if (opts.body !== undefined) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(opts.body); }
  const r = await fetch(path, o);
  let data = null;
  try { data = await r.json(); } catch { /* empty */ }
  if (r.status === 401 && path !== '/api/login') { S.me = null; location.hash = '#/login'; throw new Error('Please log in.'); }
  if (!r.ok) { const e = new Error((data && data.error) || 'Request failed.'); e.data = data; throw e; }
  return data;
}

// Broken or missing photos fall back to initials.
document.addEventListener('error', e => {
  const img = e.target;
  if (img.tagName === 'IMG' && img.classList.contains('photo')) {
    const d = document.createElement('div');
    d.className = 'initials' + (img.classList.contains('big') ? ' big' : '');
    d.textContent = img.dataset.ini || '?';
    img.replaceWith(d);
  }
}, true);

// Tap a member photo to see it large (without opening the member behind it).
document.addEventListener('click', e => {
  const img = e.target.closest && e.target.closest('img.photo');
  if (!img) return;
  e.preventDefault(); e.stopPropagation();
  modal(`<div class="photo-view">
      <img src="${img.getAttribute('src')}" alt="${esc(img.alt)}">
      <div class="row" style="margin-top:12px"><div class="grow"><b>${esc(img.dataset.name || '')}</b><div class="small muted">${esc(img.dataset.no || '')}</div></div>
        <button type="button" class="btn small" data-close>Close</button></div></div>`);
}, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#modal').classList.contains('hidden')) closeModal(); });

const photo = (m, big) => m.has_photo
  ? `<img class="photo${big ? ' big' : ''}" src="/api/photo/${m.id}" alt="Photo of ${esc(m.name)}" title="Tap to enlarge" loading="lazy"
      data-ini="${esc(initials(m.name))}" data-name="${esc(m.name)}" data-no="${esc(m.membership_no || '')}">`
  : `<div class="initials${big ? ' big' : ''}">${esc(initials(m.name))}</div>`;

// ---------- message templates & contact links ----------
function tpl(key) {
  return S.templates.find(t => t.key === key && t.lang === S.lang) || S.templates.find(t => t.key === key && t.lang === 'en') || { body: '' };
}
function fill(text, m) {
  const vars = { name: m.name, booth: m.booth_name || '', booth_address: m.booth_address || '', sender: S.me ? S.me.name : '', poll_date: POLL_DATE[m.poll_day] || '' };
  return String(text || '').replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? vars[k] : ''));
}
function waNumber(mobile) {
  let d = String(mobile || '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (d.length === 10) d = '91' + d;
  return d;
}
function waLink(m, key) { return `https://wa.me/${waNumber(m.mobile)}?text=${encodeURIComponent(fill(tpl(key).body, m))}`; }
function mailLink(m, key = 'reminder_email') {
  const t = tpl(key);
  return `mailto:${encodeURIComponent(m.email || '')}?subject=${encodeURIComponent(fill(t.subject, m))}&body=${encodeURIComponent(fill(t.body, m))}`;
}
const reminderKey = m => (m.booth_kind === 'evoting' ? 'reminder_evoting_whatsapp' : 'reminder_whatsapp');
function contactButtons(m, cls = '') {
  return `<div class="quick ${cls}">
    ${m.mobile ? `<a class="btn small" href="tel:${esc(m.mobile)}" data-log="call" data-id="${m.id}">Call</a>` : ''}
    ${m.mobile ? `<a class="btn small wa" href="${esc(waLink(m, reminderKey(m)))}" target="_blank" rel="noopener" data-log="whatsapp" data-id="${m.id}">WhatsApp</a>` : ''}
    ${m.email ? `<a class="btn small" href="${esc(mailLink(m))}" data-log="email" data-id="${m.id}">Email</a>` : ''}
    ${thanksMailButton(m)}
  </div>`;
}
// Gratitude email ("Heartfelt Thanks…"), for every member with an email, voted or not.
const thanksMailButton = m => (m.email ? `<a class="btn small" href="${esc(mailLink(m, 'gratitude_email'))}" data-log="email" data-purpose="thankyou" data-id="${m.id}">Email thanks</a>` : '');
// Log every contact action; the link itself opens the dialler / WhatsApp / mail app.
document.addEventListener('click', e => {
  const a = e.target.closest('a[data-log]');
  if (!a) return;
  fetch(`/api/members/${a.dataset.id}/contact`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', keepalive: true,
    body: JSON.stringify({ channel: a.dataset.log, purpose: a.dataset.purpose || 'reminder' }),
  }).catch(() => {});
}, true);

// ---------- offline queue for vote confirmations ----------
const Q_KEY = 'confirmQueue';
const queue = () => { try { return JSON.parse(localStorage.getItem(Q_KEY) || '[]'); } catch { return []; } };
const saveQueue = q => localStorage.setItem(Q_KEY, JSON.stringify(q));
async function flushQueue() {
  const q = queue();
  if (!q.length || !navigator.onLine) return;
  const left = [];
  for (const item of q) {
    try { await api(`/api/members/${item.id}/confirm`, { method: 'POST', body: item.body }); }
    catch (e) { if (e instanceof TypeError) left.push(item); }
  }
  saveQueue(left);
  if (q.length !== left.length) toast(`${q.length - left.length} saved confirmation(s) synced.`);
}
window.addEventListener('online', flushQueue);
setInterval(flushQueue, 30000);

// ---------- sign out (top bar on every screen, and Account) ----------
async function signOut() {
  if (!confirm('Sign out of the team app?')) return;
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  S.me = null; S.booths = null; S.users = null;
  if (S.es) { S.es.close(); S.es = null; }
  history.replaceState(null, '', '#/login');
  renderLogin();
}
$('#signout').onclick = signOut;

// ---------- shell ----------
function nav() {
  const me = S.me;
  const r = location.hash.split('?')[0] || '#/';
  const items = [];
  if (me.isAdmin) items.push(['#/dash', 'Dashboard'], ['#/admin/references', 'References']);
  if (!me.isAdmin || me.booths.length || me.refCount) items.push(['#/list', 'My list']);
  items.push(['#/admin/members', 'Members'], ['#/admin/booths', 'Booths']);
  if (me.isAdmin) items.push(['#/admin/team', 'Team'], ['#/admin/import', 'Import'], ['#/admin/templates', 'Messages']);
  items.push(['#/account', 'Account']);
  $('#nav').innerHTML = items.map(([h, l]) => `<a href="${h}" class="${r.startsWith(h) ? 'active' : ''}">${l}</a>`).join('');
  $('#topbar').classList.remove('hidden');
  document.body.classList.remove('auth');
  const wm = $('#watermark');
  wm.textContent = `Confidential · ${me.name}`;
  wm.classList.remove('hidden');
}

function query() {
  const q = location.hash.split('?')[1] || '';
  return Object.fromEntries(new URLSearchParams(q));
}

async function route() {
  if (S.es && !location.hash.startsWith('#/dash')) { S.es.close(); S.es = null; clearInterval(S.poll); }
  const h = location.hash.split('?')[0];
  if (!S.me) {
    try { S.me = await api('/api/me'); S.templates = await api('/api/templates'); }
    catch { return renderLogin(); }
  }
  if (h === '#/login') { location.hash = S.me.isAdmin ? '#/dash' : '#/list'; return; }
  nav();
  window.scrollTo(0, 0);
  try {
    let m;
    if (h === '' || h === '#/' ) { location.hash = S.me.isAdmin ? '#/dash' : '#/list'; return; }
    if (h === '#/list') return await renderList();
    if ((m = h.match(/^#\/m\/(\d+)$/))) return await renderMember(Number(m[1]));
    if (h === '#/account') return renderAccount();
    if (h === '#/admin/members') return await renderAdminMembers();
    if (h === '#/admin/booths') return await renderBooths();
    if (!S.me.isAdmin) { location.hash = '#/list'; return; }
    if (h === '#/dash') return await renderDash();
    if (h === '#/admin/references') return await renderReferences();
    if ((m = h.match(/^#\/admin\/m\/(\d+|new)$/))) return await renderAdminMember(m[1]);
    if (h === '#/admin/team') return await renderTeam();
    if (h === '#/admin/import') return renderImport();
    if (h === '#/admin/templates') return renderTemplates();
    location.hash = '#/dash';
  } catch (e) {
    app.innerHTML = `<div class="card"><b>Could not load this page.</b><p class="muted">${esc(e.message)}</p></div>`;
  }
}
window.addEventListener('hashchange', route);

async function loadBooths(force) { if (!S.booths || force) S.booths = await api('/api/booths'); return S.booths; }
async function loadUsers(force) { if (!S.users || force) S.users = await api('/api/admin/users'); return S.users; }

// ---------- login ----------
function renderLogin() {
  $('#topbar').classList.add('hidden');
  $('#watermark').classList.add('hidden');
  document.body.classList.add('auth');
  app.innerHTML = `<div class="login card">
    <div class="logo"><img class="cand" src="/brand/suman.jpg" alt="CS Jha Suman Kumar, FCS">
      <div class="eyebrow">NIRC Regional Council Election · ICSI 2026</div>
      <h1>CS Jha Suman Kumar, FCS</h1>
      <div class="tagline">Rethink. Rebuild. Lead.</div>
      <div class="ballot-chip">Ballot No. <b>9</b> · Give your 1st Preference</div></div>
    <form id="lf" class="stack">
      <label class="field"><span>Username</span><input name="username" type="text" autocomplete="username" autocapitalize="none" required></label>
      <label class="field"><span>Password</span><input name="password" type="password" autocomplete="current-password" required></label>
      <button class="btn primary block" type="submit">Log in</button>
      <p class="muted small" style="text-align:center">Team login — for campaign team members only. Ask the campaign admin for a login.</p>
    </form></div>`;
  $('#lf').addEventListener('submit', async e => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      await api('/api/login', { method: 'POST', body: { username: String(f.get('username')).trim().toLowerCase(), password: f.get('password') } });
      S.me = null;
      location.hash = '#/';
      route();
    } catch (err) { toast(err.message, true); }
  });
}

// ---------- team: my list ----------
// My list opens on referenced voters still to vote, all polling days.
const LS = { scope: 'mine', refgroup: 'referenced', vote: 'pending', support: '', q: '', polldate: '', nameFrom: '', nameTo: '', offset: 0 };
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
// "Name from [A] to [Z]" pickers; state lives in st.nameFrom / st.nameTo ('' = open end).
const nameRangeRow = st => `<div class="row" style="grid-column:1/-1;gap:6px;align-items:center;flex-wrap:nowrap">
    <span class="small muted" style="white-space:nowrap">Name from</span>
    <select id="name-from" class="grow"><option value="">A</option>${LETTERS.slice(1).map(l => `<option>${l}</option>`).join('')}</select>
    <span class="small muted">to</span>
    <select id="name-to" class="grow">${LETTERS.slice(0, -1).map(l => `<option>${l}</option>`).join('')}<option value="">Z</option></select>
    <button type="button" class="btn small" id="name-clear" ${st.nameFrom || st.nameTo ? '' : 'hidden'}>Clear</button>
  </div>`;
function wireNameRange(st, reload) {
  $('#name-from').value = st.nameFrom; $('#name-to').value = st.nameTo;
  const change = () => {
    st.nameFrom = $('#name-from').value; st.nameTo = $('#name-to').value; st.offset = 0;
    $('#name-clear').hidden = !(st.nameFrom || st.nameTo); reload();
  };
  $('#name-from').onchange = change; $('#name-to').onchange = change;
  $('#name-clear').onclick = () => { $('#name-from').value = ''; $('#name-to').value = ''; change(); };
}
const nameRangeTxt = st => (st.nameFrom || st.nameTo ? ` · names ${[st.nameFrom || 'A', st.nameTo || 'Z'].sort().join('–')}, sorted by name` : '');
async function renderList() {
  const me = S.me;
  const hasBooth = me.booths.length > 0, hasRef = me.refCount > 0;
  const boothLine = me.booths.length ? me.booths.map(b => `<span class="pill ${b.kind === 'evoting' ? 'ev' : 'mine'}">${esc(b.name)}</span>`).join('') : '';
  const refLine = (me.refNames || []).map(r => `<span class="pill ref">${esc(r)}</span>`).join('');
  app.innerHTML = `
    <h1>My list</h1>
    ${boothLine ? `<div class="small muted" style="margin-bottom:8px">Assigned: ${boothLine}</div>` : ''}
    ${refLine ? `<div class="small muted" style="margin-bottom:8px">Reference lists: ${refLine}</div>` : ''}
    ${!hasBooth && !hasRef ? '<div class="notice">No booth or reference members are assigned to you yet. The campaign admin will assign them.</div>' : ''}
    <div class="tabs" id="scope">
      <button class="tab" data-v="mine">All mine</button>
      ${hasBooth ? '<button class="tab" data-v="booth">My booth</button>' : ''}
      ${hasRef ? '<button class="tab" data-v="ref">My references</button>' : ''}
    </div>
    <div class="filters">
      <input type="search" id="q" placeholder="Search name, membership no, mobile" value="${esc(LS.q)}">
      <select id="vote"><option value="pending">Not voted</option><option value="voted">Voted</option><option value="">All</option></select>
      <select id="support"><option value="">Any support</option><option>Committed</option><option>Leaning</option><option>Unknown</option><option>Not with us</option><option>Wrong number</option></select>
      <select id="refgroup" style="grid-column:1/-1"><option value="referenced">Referenced voters only</option><option value="others">Others (no reference)</option><option value="">All voters</option></select>
      <select id="polldate" style="grid-column:1/-1">${POLL_OPTS}</select>
      ${nameRangeRow(LS)}
    </div>
    <div id="summary" class="small muted"></div>
    <div id="list"></div>
    <div class="pager" id="pager"></div>`;
  $$('#scope .tab').forEach(b => {
    b.classList.toggle('on', b.dataset.v === LS.scope);
    b.onclick = () => { LS.scope = b.dataset.v; LS.offset = 0; renderList(); };
  });
  $('#vote').value = LS.vote; $('#support').value = LS.support;
  $('#vote').onchange = e => { LS.vote = e.target.value; LS.offset = 0; loadList(); };
  $('#support').onchange = e => { LS.support = e.target.value; LS.offset = 0; loadList(); };
  $('#polldate').value = LS.polldate || '';
  $('#polldate').onchange = e => { LS.polldate = e.target.value; LS.offset = 0; loadList(); };
  wireNameRange(LS, loadList);
  $('#refgroup').value = LS.refgroup;
  $('#refgroup').onchange = e => { LS.refgroup = e.target.value; LS.offset = 0; loadList(); };
  let t;
  $('#q').oninput = e => { clearTimeout(t); t = setTimeout(() => { LS.q = e.target.value; LS.offset = 0; loadList(); }, 300); };
  await loadList();
}

async function loadList() {
  const p = new URLSearchParams({ scope: LS.scope, refgroup: LS.refgroup, vote: LS.vote, support: LS.support, polldate: LS.polldate || '', q: LS.q, offset: LS.offset, limit: 50,
    name_from: LS.nameFrom, name_to: LS.nameTo });
  const d = await api('/api/members?' + p);
  const dayTxt = { '17-18': ' · Polling booths (17 or 18 Dec)', evoting: ' · E-voting' }[LS.polldate] || '';
  const grpTxt = { referenced: ' · referenced voters', others: ' · Others (no reference)' }[LS.refgroup] || '';
  $('#summary').textContent = `${d.total} member${d.total === 1 ? '' : 's'}${grpTxt}${dayTxt}${nameRangeTxt(LS)}`;
  $('#list').innerHTML = d.rows.map(memberCard).join('') || '<div class="card muted">No members match.</div>';
  $$('#list .member').forEach(el => { el.onclick = e => { if (!e.target.closest('a')) location.hash = `#/m/${el.dataset.id}`; }; });
  wireMarkVoted($('#list'), d.rows, loadList);
  pager(d, off => { LS.offset = off; loadList(); });
}

function pager(d, go) {
  const el = $('#pager');
  if (!el) return;
  if (d.total <= d.limit) { el.innerHTML = ''; return; }
  el.innerHTML = `<button class="btn small" id="prev" ${d.offset ? '' : 'disabled'}>Previous</button>
    <span class="small muted">${d.offset + 1}–${Math.min(d.offset + d.limit, d.total)} of ${d.total}</span>
    <button class="btn small" id="next" ${d.offset + d.limit < d.total ? '' : 'disabled'}>Next</button>`;
  $('#prev').onclick = () => { go(Math.max(0, d.offset - d.limit)); window.scrollTo(0, 0); };
  $('#next').onclick = () => { go(d.offset + d.limit); window.scrollTo(0, 0); };
}

const POLL_DATE = { '17-18': '17 or 18 Dec', evoting: 'the e-voting window' };
const POLL_OPTS = `<option value="">Any polling day</option><option value="17-18">Polling booths (17 or 18 Dec)</option><option value="evoting">E-voting</option>`;
// Every polling booth votes on 17 or 18 Dec now, so no per-booth day badge is needed.
const dayPill = () => '';

function statusPills(m) {
  const out = [];
  out.push(m.vote_status === 'Voted'
    ? `<span class="pill voted">Voted${m.voted_mode ? ' · ' + MODE_LABEL[m.voted_mode] : ''}${m.preference != null ? ' · ' + PREF_LABEL(m.preference) : ''}</span>`
    : '<span class="pill pending">Not voted</span>');
  if (m.support_status === 'Committed') out.push('<span class="pill committed">Committed</span>');
  else out.push(`<span class="pill">${esc(m.support_status)}</span>`);
  if (m.my_booth) out.push('<span class="pill mine">My booth</span>');
  if (m.my_ref) out.push('<span class="pill mine">My reference</span>');
  if (m.booth_kind === 'evoting') out.push('<span class="pill ev">E-voting</span>');
  if (m.vote_status !== 'Voted') out.push(dayPill(m.poll_day));
  return out.join('');
}

function memberCard(m) {
  return `<div class="card"><div class="member" data-id="${m.id}">
    ${photo(m)}
    <div class="grow">
      <div class="name">${esc(m.name)}</div>
      <div class="meta">${esc(m.membership_no)}${m.city ? ' · ' + esc(m.city) : ''}</div>
      <div class="meta">${esc(m.booth_name || 'No booth')}${m.booth_address ? ' — ' + esc(m.booth_address) : ''}</div>
      ${m.reference_names ? `<div class="meta">Ref: ${esc(m.reference_names)}</div>` : ''}
      ${m.evoting_group ? `<div class="meta">E-voting group: ${esc(m.evoting_group)}</div>` : ''}
      <div>${statusPills(m)}</div>
    </div></div>
    ${m.vote_status !== 'Voted' ? contactButtons(m) + `<div class="quick">${markVotedButton(m)}</div>` : (m.email ? `<div class="quick">${thanksMailButton(m)}</div>` : '')}
  </div>`;
}

// ---------- vote confirmation (shared by the member page and the quick "Mark voted" button) ----------
// Sends one confirmation. Returns true when it was recorded or queued offline; then done() runs after the user closes the result.
async function sendConfirm(m, body, done) {
  try {
    const r = await api(`/api/members/${m.id}/confirm`, { method: 'POST', body });
    if (r.second) {
      closeModal();
      toast(r.mismatch ? 'Recorded. The preference differs from the first confirmation — flagged for HQ.' : 'Second confirmation recorded.');
      done();
      return true;
    }
    const emailLine = r.email && r.email.sent ? 'Thank-you email sent.' : r.email && r.email.reason === 'auto_off' ? 'Thank-you email not sent (automatic email is off).' : (m.email && !m.opted_out ? 'Thank-you email not sent (email service off).' : 'No email on record.');
    const card = modal(`<h2 style="margin-top:0">Vote confirmed ✓</h2>
      <p><b>${esc(m.name)}</b> is marked as voted.</p><p class="small muted">${emailLine}</p>
      ${m.mobile ? `<a class="btn wa block" href="${esc(waLink(m, 'thankyou_whatsapp'))}" target="_blank" rel="noopener" data-log="whatsapp" data-purpose="thankyou" data-id="${m.id}">Send WhatsApp thank-you</a>` : ''}
      <button class="btn block" data-close style="margin-top:8px">Done</button>`);
    card.querySelector('[data-close]').addEventListener('click', () => { closeModal(); done(); });
    card.querySelector('a.wa') && card.querySelector('a.wa').addEventListener('click', () => setTimeout(() => { closeModal(); done(); }, 400));
    return true;
  } catch (e) {
    if (e instanceof TypeError) {
      const q = queue(); q.push({ id: m.id, body, at: Date.now() }); saveQueue(q);
      closeModal();
      toast('No signal — confirmation saved on this phone and will sync automatically.');
      return true;
    }
    toast(e.message, true);
    return false;
  }
}

function markVotedButton(m) {
  return m.vote_status === 'Voted' ? '' : `<button type="button" class="btn small good" style="white-space:nowrap" data-markvote="${m.id}">Mark voted</button>`;
}

// Quick "Mark voted" from a list: ask where and the preference, then confirm without opening the member page.
async function quickVote(m, done) {
  const ev = m.booth_kind === 'evoting';
  const booths = ev ? [] : await loadBooths();
  const card = modal(`<h2 style="margin-top:0">Mark voted</h2>
    <p style="margin:0 0 10px"><b>${esc(m.name)}</b><br><span class="small muted">${esc(m.membership_no)} · ${esc(m.booth_name || 'No booth')}</span></p>
    <div class="small muted" style="margin-bottom:6px">Where did the member vote?</div>
    <div class="choice" id="qv-mode">
      ${ev ? '<button type="button" data-v="evoting" class="on">Voted by e-voting</button>'
           : '<button type="button" data-v="registered">At registered booth</button><button type="button" data-v="other">At another booth</button>'}
    </div>
    <div id="qv-other-wrap" class="hidden" style="margin-top:8px">
      <select id="qv-other"><option value="">Choose the booth…</option>
        ${booths.filter(b => b.kind === 'booth' && b.id !== m.booth_id).map(b => `<option value="${b.id}">${esc(b.name)}${b.city ? ' — ' + esc(b.city) : ''}</option>`).join('')}
      </select></div>
    <div class="small muted" style="margin:12px 0 6px">Preference given to Suman (only if the member says)</div>
    <div class="choice" id="qv-pref">${[1, 2, 3, 4, 5].map(p => `<button type="button" data-v="${p}">${p}</button>`).join('')}<button type="button" data-v="0">Not disclosed</button></div>
    <button class="btn good block" id="qv-go" style="margin-top:14px" disabled>Confirm vote</button>
    <button class="btn block" id="qv-cancel" style="margin-top:8px">Cancel</button>`);
  const sel = { mode: ev ? 'evoting' : (m.booth_id ? null : 'other'), pref: null };
  const q = s => card.querySelector(s), qa = s => [...card.querySelectorAll(s)];
  const refresh = () => {
    qa('#qv-mode button').forEach(b => b.classList.toggle('on', b.dataset.v === sel.mode));
    qa('#qv-pref button').forEach(b => b.classList.toggle('on', String(sel.pref) === b.dataset.v));
    q('#qv-other-wrap').classList.toggle('hidden', sel.mode !== 'other');
    q('#qv-go').disabled = !sel.mode || (sel.mode === 'other' && !q('#qv-other').value);
  };
  qa('#qv-mode button').forEach(b => { b.onclick = () => { sel.mode = b.dataset.v; refresh(); }; });
  qa('#qv-pref button').forEach(b => { b.onclick = () => { sel.pref = sel.pref === Number(b.dataset.v) ? null : Number(b.dataset.v); refresh(); }; });
  q('#qv-other').onchange = refresh;
  q('#qv-cancel').onclick = closeModal;
  refresh();
  q('#qv-go').onclick = async () => {
    q('#qv-go').disabled = true;
    const body = { mode: sel.mode, preference: sel.pref, booth_id: sel.mode === 'other' ? Number(q('#qv-other').value) : undefined };
    if (!(await sendConfirm(m, body, done))) q('#qv-go').disabled = false;
  };
}

// Wire the "Mark voted" buttons inside a list to the rows that list just drew.
function wireMarkVoted(root, rows, done) {
  root.querySelectorAll('[data-markvote]').forEach(b => {
    b.onclick = e => { e.stopPropagation(); const m = rows.find(r => r.id === Number(b.dataset.markvote)); if (m) quickVote(m, done); };
  });
}

// ---------- member detail ----------
async function renderMember(id) {
  const [m, booths] = await Promise.all([api(`/api/members/${id}`), loadBooths()]);
  const ev = m.booth_kind === 'evoting';
  const voted = m.vote_status === 'Voted';
  app.innerHTML = `
    <div class="row" style="margin-bottom:8px"><button type="button" class="btn small" id="back">← Back</button>
      ${S.me.isAdmin ? `<a href="#/admin/m/${m.id}" class="btn small">Edit record</a>` : ''}</div>
    <div class="card">
      <div class="row" style="align-items:flex-start">${photo(m, true)}
        <div class="grow"><h1 style="margin:0">${esc(m.name)}</h1>
          <div class="muted">${esc(m.membership_no)}${m.category && !String(m.membership_no).includes(m.category) ? ' · ' + esc(m.category) : ''}${m.member_no && m.member_no !== m.membership_no ? ' · Member No. ' + esc(m.member_no) : ''}</div><div>${statusPills(m)}</div></div></div>
      <dl class="kv" style="margin-top:12px">
        <dt>${ev ? 'Votes by' : 'Polling booth'}</dt><dd>${esc(m.booth_name || '—')}</dd>
        ${!ev ? `<dt>Booth address</dt><dd>${esc(m.booth_address || '—')}</dd>` : ''}
        <dt>Mobile</dt><dd>${esc(m.mobile || '—')}</dd>
        <dt>Email</dt><dd>${esc(m.email || '—')}${m.opted_out ? ' <span class="pill">Opted out of email</span>' : ''}</dd>
        <dt>City</dt><dd>${esc([m.city, m.state, m.pincode].filter(Boolean).join(', ') || '—')}</dd>
        ${m.designation ? `<dt>Designation / Organisation</dt><dd>${esc(m.designation)}</dd>` : ''}
        ${m.in_practice ? `<dt>In practice</dt><dd>${esc(m.in_practice)}</dd>` : ''}
        <dt>Reference</dt><dd>${refList(m).length ? refList(m).map(r => `<span class="pill ref">${esc(r)}</span>`).join('') : '<span class="muted">Others (general list)</span>'}</dd>
        ${m.references.length ? `<dt>Team follow-up</dt><dd>${m.references.map(r => `<span class="pill ref">${esc(r.name)}${r.relation ? ' · ' + esc(r.relation) : ''}</span>`).join('')}</dd>` : ''}
        ${voted ? `<dt>Confirmed</dt><dd>${esc(m.confirmed_by_name || (m.vote_source === 'official' ? 'Official ICSI voted list' : ''))} · ${fmtTime(m.confirmed_at)}${m.voted_booth_name && m.voted_mode === 'other' ? ' · at ' + esc(m.voted_booth_name) : ''}</dd>` : ''}
      </dl>
    </div>

    <div class="card">
      <div class="row"><h2 class="grow" style="margin:0">Contact</h2>
        <div class="tabs" style="margin:0"><button class="tab" data-lang="en">English</button><button class="tab" data-lang="hi">हिंदी</button></div></div>
      <div id="contact">${contactButtons(m)}</div>
      <label class="field" style="margin-top:10px"><span>Support status</span>
        <select id="support">${['Committed', 'Leaning', 'Unknown', 'Not with us', 'Wrong number'].map(s => `<option ${s === m.support_status ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
    </div>

    <div class="card" id="confirm-card">
      <h2 style="margin-top:0">${voted ? 'Add a confirmation' : 'Confirm vote'}</h2>
      ${voted ? '<p class="small muted">This vote is already counted. A second confirmation is recorded for cross-checking only.</p>' : ''}
      <div class="small muted" style="margin-bottom:6px">Where did the member vote?</div>
      <div class="choice" id="mode">
        ${ev ? '<button data-v="evoting">Voted by e-voting</button>'
             : `<button data-v="registered">At registered booth</button><button data-v="other">At another booth</button>`}
      </div>
      <div id="other-wrap" class="hidden" style="margin-top:8px">
        <select id="other-booth"><option value="">Choose the booth…</option>
          ${booths.filter(b => b.kind === 'booth' && b.id !== m.booth_id).map(b => `<option value="${b.id}">${esc(b.name)}${b.city ? ' — ' + esc(b.city) : ''}</option>`).join('')}
        </select></div>
      <div class="small muted" style="margin:12px 0 6px">Preference given to Suman (only if the member says)</div>
      <div class="choice" id="pref">
        ${[1, 2, 3, 4, 5].map(p => `<button data-v="${p}">${p}</button>`).join('')}<button data-v="0">Not disclosed</button>
      </div>
      <button class="btn good block" id="do-confirm" style="margin-top:14px" disabled>Confirm vote</button>
      ${m.can_undo ? '<button class="btn danger block" id="undo" style="margin-top:8px">Undo vote</button>' : ''}
    </div>

    ${m.confirmations.length || m.contacts.length ? `<div class="card"><h2 style="margin-top:0">History</h2>
      ${m.confirmations.map(c => `<div class="small">${c.undone ? '<s>' : ''}${c.is_primary ? 'Vote confirmed' : 'Second confirmation'} · ${MODE_LABEL[c.voted_mode] || c.voted_mode}${c.booth_name ? ' (' + esc(c.booth_name) + ')' : ''} · ${PREF_LABEL(c.preference)} · ${esc(c.user_name || '')} · ${fmtTime(c.created_at)}${c.undone ? '</s> (undone)' : ''}</div>`).join('')}
      ${m.contacts.map(c => `<div class="small muted">${c.channel} (${c.purpose}) · ${esc(c.user_name || '')} · ${fmtTime(c.created_at)}</div>`).join('')}
    </div>` : ''}`;

  $('#back').onclick = () => (history.length > 1 ? history.back() : (location.hash = '#/list'));
  $$('[data-lang]').forEach(b => {
    b.classList.toggle('on', b.dataset.lang === S.lang);
    b.onclick = () => { S.lang = b.dataset.lang; localStorage.setItem('lang', S.lang); $$('[data-lang]').forEach(x => x.classList.toggle('on', x === b)); $('#contact').innerHTML = contactButtons(m); };
  });
  $('#support').onchange = async e => {
    try { await api(`/api/members/${id}/support`, { method: 'PATCH', body: { support_status: e.target.value } }); toast('Support status saved.'); }
    catch (err) { toast(err.message, true); }
  };

  const sel = { mode: ev ? 'evoting' : null, pref: null };
  const refresh = () => {
    $$('#mode button').forEach(b => b.classList.toggle('on', b.dataset.v === sel.mode));
    $$('#pref button').forEach(b => b.classList.toggle('on', String(sel.pref) === b.dataset.v));
    $('#other-wrap').classList.toggle('hidden', sel.mode !== 'other');
    $('#do-confirm').disabled = !sel.mode || (sel.mode === 'other' && !$('#other-booth').value);
  };
  $$('#mode button').forEach(b => { b.onclick = () => { sel.mode = b.dataset.v; refresh(); }; });
  $$('#pref button').forEach(b => { b.onclick = () => { sel.pref = sel.pref === Number(b.dataset.v) ? null : Number(b.dataset.v); refresh(); }; });
  $('#other-booth').onchange = refresh;
  refresh();

  $('#do-confirm').onclick = async () => {
    const body = { mode: sel.mode, preference: sel.pref, booth_id: sel.mode === 'other' ? Number($('#other-booth').value) : undefined };
    $('#do-confirm').disabled = true;
    if (!(await sendConfirm(m, body, () => renderMember(id)))) $('#do-confirm').disabled = false;
  };
  if ($('#undo')) $('#undo').onclick = async () => {
    if (!confirm('Undo this vote confirmation?')) return;
    try { await api(`/api/members/${id}/undo`, { method: 'POST' }); toast('Vote undone.'); renderMember(id); }
    catch (e) { toast(e.message, true); }
  };
}

// ---------- dashboard ----------
const natural = (a, b) => String(a || '').localeCompare(String(b || ''), 'en', { numeric: true, sensitivity: 'base' });
const BV = { filter: '', sort: 'number', day: '', page: 0, evPage: 0, cityFilter: '', cityPage: 0 };
const EV_PAGE = 10;
// Previous / Next under a table; key says which page counter it moves (page or evPage).
function pageBar(key, total) {
  const pages = Math.ceil(total / EV_PAGE);
  BV[key] = Math.max(0, Math.min(BV[key], pages - 1));
  const from = BV[key] * EV_PAGE, to = Math.min(from + EV_PAGE, total);
  const bar = pages > 1 ? `<div class="pager"><button class="btn small" data-pg="${key}" data-to="${BV[key] - 1}" ${BV[key] === 0 ? 'disabled' : ''}>← Previous</button>
      <span class="small muted">${from + 1}–${to} of ${total} · page ${BV[key] + 1} of ${pages}</span>
      <button class="btn small" data-pg="${key}" data-to="${BV[key] + 1}" ${BV[key] >= pages - 1 ? 'disabled' : ''}>Next →</button></div>` : '';
  return { from, to, bar };
}
// City-wise totals of all voters on the list, with a filter and a Total row.
// Votes for Suman: referenced vs non-referenced voters (non-referenced split into e-voting groups and the rest).
function favourSection(d) {
  const rows = d.favour || [];
  if (!rows.length) return '';
  const get = k => rows.find(r => r.k === k) || {};
  const keys = ['members', 'voted', 'p1', 'p2', 'p35', 'undisclosed', 'official'];
  const add = (...l) => Object.fromEntries(keys.map(k => [k, l.reduce((s, r) => s + n(r[k]), 0)]));
  const R = get('ref'), E = get('egroup'), O = get('other'), NR = add(E, O), ALL = add(R, E, O);
  const fmt = v => n(v).toLocaleString('en-IN');
  const tr = (name, r, link, style = '') => `<tr${link ? ` class="click" data-fav="${esc(link)}"` : ''}${style}>
    <td>${name}</td><td class="num">${fmt(r.members)}</td><td class="num">${fmt(r.voted)}</td>
    <td class="num"><b>${fmt(r.p1)}</b></td><td class="num">${fmt(r.p2)}</td><td class="num">${fmt(r.p35)}</td><td class="num">${fmt(r.undisclosed)}</td>
    <td class="num">${fmt(r.official)}</td><td class="num"><b>${pct(r.p1, r.voted)}%</b></td></tr>`;
  // Estimate only: referenced members marked Voted from the official list have no preference on record.
  const X = n(R.official), e1 = Math.round(X * 0.5), e2 = Math.round(X * 0.3), e3 = X - e1 - e2;
  const strong = ' style="border-top:2px solid #d1d5db;background:#f9fafb"';
  return `<h2>Voters in favour of Suman <span class="small muted">· referenced and non-referenced</span></h2>
    <div class="kpis">
      <div class="kpi accent"><b>${fmt(ALL.p1)}</b><span>1st preference · all voters</span></div>
      <div class="kpi"><b>${fmt(R.p1)}</b><span>1st pref · referenced</span></div>
      <div class="kpi"><b>${fmt(NR.p1)}</b><span>1st pref · non-referenced</span></div>
      <div class="kpi"><b>${fmt(ALL.p2)}</b><span>2nd preference · all voters</span></div>
    </div>
    <div class="card scroll"><table class="t"><thead><tr><th>Voters</th><th class="num">Members</th><th class="num">Voted</th><th class="num">1st pref</th><th class="num">2nd pref</th><th class="num">3rd–5th</th><th class="num">Not disclosed</th><th class="num">Official list · no pref</th><th class="num">1st pref share</th></tr></thead>
      <tbody>${tr('<b>Referenced</b>', R, 'referenced')}
        ${tr('<b>Non-referenced</b>', NR, 'others', ' style="border-top:1px solid #e5e7eb"')}
        ${tr('<span class="muted">&nbsp;&nbsp;· E-voting groups</span>', E, 'egroup')}
        ${tr('<span class="muted">&nbsp;&nbsp;· Others</span>', O)}</tbody>
      <tfoot>${tr('<b>All voters</b>', ALL, 'all', strong)}</tfoot></table></div>
    <p class="small muted" style="margin-top:-4px">1st pref share = 1st preference votes out of those who voted. "Official list · no pref" = marked Voted from the ICSI list of voters; their preference is not known.</p>
    ${X ? `<div class="notice" style="margin:8px 0 4px"><b>Estimate, not recorded preferences.</b> ${fmt(X)} referenced members are marked Voted from the official ICSI list with no preference on record.
      If they split 50% / 30% / 20%: about <b>${fmt(e1)}</b> 1st, <b>${fmt(e2)}</b> 2nd and <b>${fmt(e3)}</b> 3rd preference.
      Recorded 1st preference from referenced voters: ${fmt(R.p1)}; with the estimate, about <b>${fmt(n(R.p1) + e1)}</b>.</div>` : ''}`;
}
// E-voting outreach: groups of e-voting members (not reference lists), with what they voted.
function evotingSection(d) {
  const rows = d.evoting || [];
  if (!rows.length) return '';
  const groups = rows.filter(r => !r.grp.startsWith('~'));
  const other = k => rows.find(r => r.grp === k) || {};
  const sum = (list, k) => list.reduce((s, r) => s + n(r[k]), 0);
  const tot = list => ({ members: sum(list, 'members'), voted: sum(list, 'voted'), p1: sum(list, 'p1'), p2: sum(list, 'p2'), p35: sum(list, 'p35'), undisclosed: sum(list, 'undisclosed'), official: sum(list, 'official') });
  const G = tot(groups), A = tot(rows), R = other('~ref'), N = other('~none');
  const fmt = v => n(v).toLocaleString('en-IN');
  const tr = (name, r, link, bold) => `<tr${link ? ` class="click" data-eg="${esc(link)}"` : ''}${bold ? ' style="border-top:2px solid #d1d5db;background:#f9fafb"' : ''}>
    <td>${bold ? '<b>' + esc(name) + '</b>' : esc(name)}</td><td class="num">${fmt(r.members)}</td><td class="num"><b>${fmt(r.voted)}</b></td>
    <td class="num"><b>${fmt(r.p1)}</b></td><td class="num">${fmt(r.p2)}</td><td class="num">${fmt(r.p35)}</td><td class="num">${fmt(r.undisclosed)}</td><td class="num">${fmt(r.official)}</td>
    <td style="width:110px"><div class="bar"><i style="width:${pct(r.voted, r.members)}%"></i></div><div class="small muted">${pct(r.voted, r.members)}%</div></td></tr>`;
  return `<h2>E-voting outreach <span class="small muted">· e-voting groups, not reference lists</span></h2>
    <div class="kpis">
      <div class="kpi accent"><b>${fmt(G.voted)}</b><span>Voted · of ${fmt(G.members)} in the groups</span></div>
      <div class="kpi"><b>${fmt(G.p1)}</b><span>1st preference to Suman</span></div>
      <div class="kpi"><b>${fmt(G.p2)}</b><span>2nd preference</span></div>
      <div class="kpi"><b>${fmt(G.undisclosed)}</b><span>Voted · not disclosed</span></div>
    </div>
    ${groups.length ? `<div class="card scroll"><table class="t"><thead><tr><th>Group</th><th class="num">Members</th><th class="num">Voted</th><th class="num">1st pref</th><th class="num">2nd pref</th><th class="num">3rd–5th</th><th class="num">Not disclosed</th><th class="num">Official list · no pref</th><th>Turnout</th></tr></thead>
      <tbody>${groups.map(r => tr(r.grp, r, r.grp)).join('')}</tbody>
      <tfoot>${tr('Total · e-voting groups', G, '*', true)}</tfoot></table></div>` : ''}
    <p class="small muted" style="margin-top:-4px">Other e-voting members: ${fmt(R.members)} in reference lists (${fmt(R.voted)} voted, ${fmt(R.p1)} 1st pref) · ${fmt(N.members)} with no reference (${fmt(N.voted)} voted).
      All e-voting: ${fmt(A.members)} members, ${fmt(A.voted)} voted, ${fmt(A.p1)} 1st pref.</p>`;
}
function citiesSection(d) {
  const all = d.cities || [];
  const f = BV.cityFilter.trim().toLowerCase();
  const rows = all.filter(c => !f || c.city.toLowerCase().includes(f));
  const sum = k => rows.reduce((s, c) => s + n(c[k]), 0);
  const T = { total: sum('total'), referenced: sum('referenced'), committed: sum('committed'), voted: sum('voted'), first_pref: sum('first_pref'), wrong_number: sum('wrong_number') };
  const p = pageBar('cityPage', rows.length);
  const tr = (c, cls = '') => `<tr${cls}><td>${cls ? '<b>' + esc(c.city) + '</b>' : esc(c.city)}</td><td class="num"><b>${n(c.total).toLocaleString('en-IN')}</b></td>
    <td class="num">${n(c.referenced).toLocaleString('en-IN')}</td><td class="num">${n(c.committed).toLocaleString('en-IN')}</td>
    <td class="num">${n(c.voted).toLocaleString('en-IN')}</td><td class="num">${n(c.first_pref).toLocaleString('en-IN')}</td>
    <td class="num">${n(c.wrong_number).toLocaleString('en-IN')}</td>
    <td style="width:110px"><div class="bar"><i style="width:${pct(c.voted, c.total)}%"></i></div><div class="small muted">${pct(c.voted, c.total)}%</div></td></tr>`;
  return `<h2>City-wise voters <span class="small muted">· all voters on the list · ${all.length} cities</span></h2>
    <input type="search" id="cv-filter" placeholder="Filter by city" value="${esc(BV.cityFilter)}" style="margin-bottom:8px">
    <div class="card scroll"><table class="t"><thead><tr><th>City</th><th class="num">Total voters</th><th class="num">Referenced</th><th class="num">Committed</th><th class="num">Voted</th><th class="num">1st pref</th><th class="num">Wrong number</th><th>Turnout</th></tr></thead>
      <tbody>${rows.slice(p.from, p.to).map(c => tr(c)).join('') || '<tr><td colspan="8" class="muted">No cities match.</td></tr>'}</tbody>${rows.length ? `<tfoot>${tr({ city: f ? `Total · ${rows.length} matching cities` : 'Total · all cities', ...T }, ' style="border-top:2px solid #d1d5db;background:#f9fafb"')}</tfoot>` : ''}</table></div>
    ${p.bar}`;
}
// One table per booth type: booth, its team (votes each confirmed there) and turnout.
function boothsSection(d) {
  const team = new Map();
  for (const r of d.boothTeam || []) {
    if (!team.has(r.booth_id)) team.set(r.booth_id, { voted_here: n(r.voted_here), people: [] });
    if (r.user_id) team.get(r.booth_id).people.push(r);
  }
  const f = BV.filter.trim().toLowerCase();
  const match = b => !f || [b.name, b.team, b.address].some(x => String(x || '').toLowerCase().includes(f));
  const lag = b => pct(b.committed_voted, b.committed);
  const sortFn = BV.sort === 'lagging' ? (a, b) => lag(a) - lag(b) || natural(a.name, b.name) : (a, b) => natural(a.name, b.name);
  const row = b => {
    const t = team.get(b.id) || { voted_here: 0, people: [] };
    const byTeam = t.people.reduce((s, p) => s + n(p.confirmed_here), 0);
    const people = t.people.length
      ? t.people.map(p => `<div class="tm"><span><b>${esc(p.user_name)}</b>${p.user_mobile ? ` · <a href="tel:${esc(p.user_mobile)}">${esc(p.user_mobile)}</a>` : ''}</span>
          <span class="tm-n" title="Votes confirmed at this booth">${n(p.confirmed_here)}</span></div>`).join('')
        + (t.voted_here > byTeam ? `<div class="tm muted"><span>Confirmed by others</span><span class="tm-n other">${t.voted_here - byTeam}</span></div>` : '')
      : `<span class="pill pending">No team assigned</span>`;
    return `<tr>
      <td class="click" data-booth="${b.id}"><b>${esc(b.name)}</b> ${dayPill(b.poll_day)}${b.address && b.kind === 'booth' ? `<div class="small muted">${esc(b.address)}</div>` : ''}<div class="small muted">${n(b.members)} referenced voters</div></td>
      <td class="team-cell">${people}</td>
      <td class="num"><b>${t.voted_here}</b></td>
      <td class="num">${n(b.committed)}</td><td class="num">${n(b.committed_voted)}</td>
      <td style="width:110px"><div class="bar"><i style="width:${lag(b)}%"></i></div><div class="small muted">${lag(b)}%</div></td>
      <td class="num">${n(b.voted)}</td><td class="num">${n(b.first_pref)}</td></tr>`;
  };
  const head = first => `<thead><tr><th>${first}</th><th>Team · votes confirmed here</th><th class="num">Confirmed at booth</th><th class="num">Committed</th><th class="num">Committed voted</th><th>Turnout</th><th class="num">Members voted</th><th class="num">1st pref</th></tr></thead>`;
  const allBooths = d.booths.filter(b => b.kind === 'booth');
  const booths = allBooths.filter(b => !BV.day || b.poll_day === BV.day).filter(match).sort(sortFn);
  const bp = pageBar('page', booths.length);
  const ev = d.booths.filter(b => b.kind === 'evoting' && (n(b.members) || (team.get(b.id) || { people: [] }).people.length)).filter(match).sort(sortFn);
  const noTeam = allBooths.filter(b => (!BV.day || b.poll_day === BV.day) && !((team.get(b.id) || { people: [] }).people.length)).length;
  return `<div class="row" style="margin:18px 0 8px"><h2 class="grow" style="margin:0">Polling booths <span class="small muted">· referenced voters</span>
      ${noTeam ? `<span class="small" style="color:var(--saffron-deep)">· ${noTeam} without a team</span>` : ''}</h2>
      <div class="tabs" style="margin:0"><button class="tab ${BV.sort === 'number' ? 'on' : ''}" data-sort="number">By booth no.</button><button class="tab ${BV.sort === 'lagging' ? 'on' : ''}" data-sort="lagging">Lagging first</button></div></div>
    <input type="search" id="bv-filter" placeholder="Filter by booth no., venue or team member" value="${esc(BV.filter)}" style="margin-bottom:8px">
    <div class="card scroll"><table class="t booths-t">${head('Booth')}
      <tbody>${booths.slice(bp.from, bp.to).map(row).join('') || '<tr><td colspan="8" class="muted">No booths match.</td></tr>'}</tbody></table></div>
    ${bp.bar}
    ${ev.length ? (() => {
      const ep = pageBar('evPage', ev.length);
      return `<h2>E-voting cities <span class="small muted">· ${ev.length} cities</span></h2>
    <div class="card scroll"><table class="t booths-t">${head('City')}<tbody>${ev.slice(ep.from, ep.to).map(row).join('')}</tbody></table></div>
    ${ep.bar}`;
    })() : ''}
    <p class="small muted">All figures count referenced voters only ("Others" are left out). "Confirmed at booth" counts votes cast at that booth; "Members voted" counts referenced members registered there who voted anywhere.</p>`;
}

function pollDayCards(rows) {
  const by = Object.fromEntries((rows || []).map(r => [r.day, r]));
  const card = (key, title, sub, accent) => {
    const r = by[key] || {};
    const pending = n(r.referenced) - n(r.voted);
    return `<div class="card dayc ${accent ? 'accent' : ''}">
      <div class="row"><div class="grow"><b>${title}</b><div class="small muted">${sub} · ${n(r.centres)} centres</div></div>
        <b class="dayc-pct">${pct(r.voted, r.referenced)}%</b></div>
      <div class="bar ${accent ? 'saffron' : ''}" style="margin:8px 0"><i style="width:${pct(r.voted, r.referenced)}%"></i></div>
      <div class="small">${n(r.voted)} of ${n(r.referenced)} referenced voted · <b>${pending} still to vote</b> · committed pending ${n(r.committed) - n(r.committed_voted)}</div>
      ${pending ? `<a class="btn ${accent ? 'saffron' : ''} small" style="margin-top:8px" href="#/admin/members?group=referenced&polldate=${encodeURIComponent(key)}&vote=pending">Open the ${pending} still to vote</a>` : ''}</div>`;
  };
  return `<h2>Polling days <span class="small muted">· referenced voters</span></h2>
    <div class="grid2">${card('17-18', 'Polling booths · 17 &amp; 18 Dec', 'Every booth voter can vote on either day', true)}
      ${card('evoting', 'E-voting', 'Voters in e-voting groups')}</div>`;
}

async function renderDash() {
  app.innerHTML = '<div class="loading">Loading dashboard…</div>';
  const draw = async () => {
    const d = await api('/api/admin/dashboard');
    if (!location.hash.startsWith('#/dash')) return;
    const h = d.headline;
    const prefMap = Object.fromEntries(d.prefs.map(p => [p.preference, p.n]));
    const prefRows = [1, 2, 3, 4, 5, 0, -1].map(p => [p, n(prefMap[p])]);
    const prefMax = Math.max(1, ...prefRows.map(r => r[1]));
    app.innerHTML = `
      <div class="row"><h1 class="grow">Live dashboard</h1><span class="live ${S.es && S.es.readyState === 1 ? '' : 'off'}" id="live">${S.es && S.es.readyState === 1 ? 'Live' : 'Connecting'}</span></div>
      ${(() => { const o = d.overall || {}; const fmt = v => n(v).toLocaleString('en-IN');
        const seats = n(o.seats) || 12, quota = Math.round(n(o.voted) / seats), droop = Math.floor(n(o.voted) / (seats + 1)) + 1;
        return `<h2 style="margin-top:4px">Overall · NIRC election <span class="small muted">· all ${fmt(o.members)} voters · ${n(o.candidates)} candidates for ${seats} seats</span></h2>
      <div class="kpis">
        <div class="kpi accent"><b>${(n(o.members) ? (n(o.voted) * 100 / n(o.members)) : 0).toFixed(1)}%</b><span>Overall voting · ${fmt(o.voted)} of ${fmt(o.members)} voted</span></div>
        <div class="kpi"><b>${fmt(o.voted)}</b><span>Total votes cast</span></div>
        <div class="kpi accent"><b>${fmt(quota)}</b><span>Quota · ${fmt(o.voted)} votes ÷ ${seats} seats</span></div>
        <div class="kpi"><b>${fmt(o.first_pref)}</b><span>1st pref recorded for Suman · ${quota ? Math.round(n(o.first_pref) * 100 / quota) : 0}% of quota</span></div>
      </div>
      <p class="small muted" style="margin:-4px 0 12px">Standard single-transferable-vote (Droop) quota would be ${fmt(o.voted)} ÷ ${seats + 1} + 1 = <b>${fmt(droop)}</b>.</p>`; })()}
      <p class="small muted" style="margin:-4px 0 8px">Figures below count referenced voters only ("Others" left out).</p>
      <div class="kpis">
        <div class="kpi accent"><b>${n(h.committed_voted)}</b><span>Committed members voted</span></div>
        <div class="kpi"><b>${pct(h.committed_voted, h.committed)}%</b><span>of ${n(h.committed)} committed</span></div>
        <div class="kpi"><b>${n(h.committed) - n(h.committed_voted)}</b><span>Committed, still pending</span></div>
        <div class="kpi"><b>${n(h.voted)}</b><span>Votes confirmed</span></div>
        <div class="kpi"><b>${n(h.first_pref)}</b><span>Gave 1st preference</span></div>
        <div class="kpi"><b>${n(h.voted_elsewhere)}</b><span>Voted at another booth</span></div>
        <div class="kpi"><b>${n(h.voted_evoting)}</b><span>Voted by e-voting</span></div>
        <div class="kpi accent"><b>${pct(h.referenced_voted, h.referenced)}%</b><span>Turnout · ${n(h.referenced_voted)} of ${n(h.referenced)} referenced</span></div>
        <a class="kpi" href="#/admin/members?group=referenced&vote=&support=Wrong%20number" title="Open these members"><b>${n(h.wrong_number)}</b><span>Wrong number · ${n(h.wrong_number_all)} among all voters</span></a>
      </div>
      ${d.unlisted ? `<a class="notice" style="display:block;margin-top:10px;color:inherit;text-decoration:none" href="#/admin/members?group=&vote=unlisted"><b>${d.unlisted}</b> member(s) are marked Voted but are not on the official ICSI list of voters. Tap to check them.</a>` : ''}
      ${d.mismatches ? `<div class="notice" style="margin-top:10px">${d.mismatches} member(s) have conflicting preference confirmations. Open them from Members to check.</div>` : ''}

      ${pollDayCards(d.pollDays)}

      <h2>Preference given to Suman <span class="small muted">· referenced voters</span></h2>
      <div class="card">${prefRows.map(([p, c]) => `<div class="row small" style="margin:4px 0"><span style="width:110px">${PREF_LABEL(p)}</span>
        <div class="bar grow ${p === 1 ? 'saffron' : ''}"><i style="width:${Math.round((c / prefMax) * 100)}%"></i></div><b style="width:44px;text-align:right">${c}</b></div>`).join('')}</div>

      <div id="favour-sec">${favourSection(d)}</div>

      <div id="booths-sec">${boothsSection(d)}</div>

      <div id="evoting-sec">${evotingSection(d)}</div>

      <div id="cities-sec">${citiesSection(d)}</div>

      <h2>Reference leaderboard <span class="small muted">· referenced voters</span></h2>
      <div class="card scroll"><table class="t"><thead><tr><th>Core team member</th><th class="num">Target</th><th class="num">Tagged</th><th class="num">Voted</th><th class="num">1st pref</th><th>Of target</th></tr></thead>
        <tbody>${d.leaderboard.map(l => `<tr class="click" data-ref="${l.id}"><td>${esc(l.name)}</td><td class="num">${n(l.target) || '—'}</td><td class="num">${n(l.tagged)}</td><td class="num">${n(l.voted)}</td><td class="num">${n(l.first_pref)}</td>
          <td style="width:110px">${l.target ? `<div class="bar saffron"><i style="width:${Math.min(100, pct(l.voted, l.target))}%"></i></div><div class="small muted">${pct(l.voted, l.target)}%</div>` : ''}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No references tagged yet.</td></tr>'}</tbody></table></div>

      <h2>Latest confirmations <span class="small muted">· referenced voters</span></h2>
      <div class="card">${d.recent.map(r => `<div class="small" style="padding:4px 0;border-bottom:1px solid #f3f4f6"><a href="#/m/${r.member_id}">${esc(r.member)}</a> · ${MODE_LABEL[r.voted_mode] || ''}${r.booth ? ' (' + esc(r.booth) + ')' : ''} · ${PREF_LABEL(r.preference)} · by ${esc(r.by_name || '')}${r.is_primary ? '' : ' · second confirmation'} · <span class="muted">${fmtTime(r.created_at)}</span></div>`).join('') || '<div class="muted">No votes confirmed yet.</div>'}</div>
      <p class="small muted">Updated ${new Date(d.at).toLocaleTimeString('en-IN')}</p>`;
    $$('tr[data-ref]').forEach(tr => { tr.onclick = () => { location.hash = `#/admin/members?group=&ref=u:${tr.dataset.ref}`; }; });
    const wireBooths = () => {
      $$('#booths-sec [data-booth]').forEach(td => { td.onclick = () => { location.hash = `#/admin/members?group=referenced&booth=${td.dataset.booth}`; }; });
      const redraw = () => { $('#booths-sec').innerHTML = boothsSection(d); wireBooths(); };
      $$('#booths-sec [data-sort]').forEach(bt => { bt.onclick = () => { BV.sort = bt.dataset.sort; BV.page = 0; BV.evPage = 0; redraw(); }; });
      $$('#booths-sec [data-pg]').forEach(bt => { bt.onclick = () => { BV[bt.dataset.pg] = Number(bt.dataset.to); redraw(); }; });
      const inp = $('#bv-filter');
      inp.oninput = () => {
        BV.filter = inp.value; BV.page = 0; BV.evPage = 0; const pos = inp.selectionStart;
        $('#booths-sec').innerHTML = boothsSection(d); wireBooths();
        const again = $('#bv-filter'); again.focus(); again.setSelectionRange(pos, pos);
      };
    };
    wireBooths();
    const wireCities = () => {
      const redraw = () => { $('#cities-sec').innerHTML = citiesSection(d); wireCities(); };
      $$('#cities-sec [data-pg]').forEach(bt => { bt.onclick = () => { BV.cityPage = Number(bt.dataset.to); redraw(); }; });
      const inp = $('#cv-filter');
      inp.oninput = () => {
        BV.cityFilter = inp.value; BV.cityPage = 0; const pos = inp.selectionStart;
        redraw(); const again = $('#cv-filter'); again.focus(); again.setSelectionRange(pos, pos);
      };
    };
    wireCities();
    const favLink = { referenced: '#/admin/members?group=referenced&vote=voted', others: '#/admin/members?group=others&vote=voted',
      egroup: '#/admin/members?egroup=*&vote=voted', all: '#/admin/members?group=&vote=voted' };
    $$('#favour-sec tr[data-fav]').forEach(tr => { tr.onclick = () => { location.hash = favLink[tr.dataset.fav]; }; });
    $$('#evoting-sec tr[data-eg]').forEach(tr => { tr.onclick = () => { location.hash = '#/admin/members?egroup=' + encodeURIComponent(tr.dataset.eg); }; });
  };
  await draw();
  if (!S.es) {
    S.es = new EventSource('/api/admin/events');
    let t;
    const again = () => { clearTimeout(t); t = setTimeout(() => draw().catch(() => {}), 1200); };
    S.es.addEventListener('vote', again);
    S.es.addEventListener('update', again);
    S.es.onopen = () => { const l = $('#live'); if (l) { l.className = 'live'; l.textContent = 'Live'; } };
    S.es.onerror = () => { const l = $('#live'); if (l) { l.className = 'live off'; l.textContent = 'Reconnecting'; } };
    // Safety net if the host buffers the live stream: refresh every 20 seconds anyway.
    S.poll = setInterval(() => { if (location.hash.startsWith('#/dash')) draw().catch(() => {}); else clearInterval(S.poll); }, 20000);
  }
}

// ---------- admin: members ----------
const refList = m => [m.ref1, m.ref2, m.ref3].filter(Boolean).flatMap(r => String(r).split(/,\s*/)).filter(Boolean);
// Members opens on referenced voters, all polling days; change the filters to narrow it.
const AM = { group: 'referenced', q: '', booth: '', support: '', vote: '', ref: '', polldate: '', nameFrom: '', nameTo: '', offset: 0 };
async function renderAdminMembers() {
  const qs = query();
  if (qs.group !== undefined) { AM.group = qs.group; AM.offset = 0; AM.ref = ''; AM.booth = ''; AM.polldate = ''; }
  if (qs.polldate !== undefined) { AM.polldate = qs.polldate; AM.offset = 0; }
  if (qs.vote !== undefined) { AM.vote = qs.vote; AM.offset = 0; }
  if (qs.support !== undefined) { AM.support = qs.support; AM.offset = 0; }
  if (qs.booth !== undefined) { AM.booth = qs.booth; AM.offset = 0; }
  if (qs.ref !== undefined) { AM.ref = qs.ref; AM.offset = 0; }
  if (qs.refname !== undefined) { AM.ref = 'n:' + qs.refname; AM.group = 'referenced'; AM.offset = 0; }
  if (qs.egroup !== undefined) { AM.ref = 'g:' + qs.egroup; AM.group = ''; AM.offset = 0; }
  // Filters passed in a link apply once; clear them from the address so Back / refresh keep the user's own choice.
  if (location.hash.includes('?')) history.replaceState(null, '', '#/admin/members');
  // Team logins see only their own voters: their booths and their reference lists.
  const isAdmin = S.me.isAdmin;
  const [allBooths, users, refs] = isAdmin
    ? await Promise.all([loadBooths(true), loadUsers(), api('/api/admin/references')])
    : [await loadBooths(true), [], { rows: (S.me.refNames || []).map(name => ({ name })), totals: null, groups: [] }];
  const myBoothIds = new Set(S.me.booths.map(b => b.id));
  const booths = isAdmin ? allBooths : allBooths.filter(b => myBoothIds.has(b.id));
  if (!isAdmin) {
    if (AM.booth && !myBoothIds.has(Number(AM.booth))) AM.booth = '';
    if (AM.ref && !refs.rows.some(r => 'n:' + r.name === AM.ref)) AM.ref = '';
  }
  const T = refs.totals || {};
  const cnt = v => (refs.totals ? ` <b>${v}</b>` : '');
  app.innerHTML = `
    <div class="row"><h1 class="grow">Members</h1>${S.me.role === 'super_admin' ? '<a class="btn primary small" href="#/admin/m/new">Add member</a>' : ''}</div>
    <div class="tabs" id="groups">
      <button class="tab" data-g="referenced">Referenced${cnt(n(T.referenced))}</button>
      <button class="tab" data-g="others">Others${cnt(n(T.others))}</button>
      <button class="tab" data-g="">All${cnt(n(T.referenced) + n(T.others))}</button>
    </div>
    <div class="filters" style="grid-template-columns:1fr 1fr 1fr">
      <input type="search" id="q" placeholder="Search name, membership no, mobile, city, reference" value="${esc(AM.q)}" style="grid-column:1/-1">
      <select id="booth"><option value="">${isAdmin ? 'All booths' : 'All my booths'}</option>${booths.map(b => `<option value="${b.id}">${esc(b.name)}</option>`).join('')}</select>
      <select id="support"><option value="">Any support</option><option>Committed</option><option>Leaning</option><option>Unknown</option><option>Not with us</option><option>Wrong number</option></select>
      <select id="vote"><option value="">Voted or not</option><option value="pending">Not voted</option><option value="voted">Voted</option><option value="unlisted">Voted · not on official list</option></select>
      <select id="polldate" style="grid-column:1/-1">${POLL_OPTS}</select>
      <select id="ref" style="grid-column:1/-1"><option value="">Any reference</option>
        <optgroup label="${isAdmin ? 'Reference (from member list)' : 'My reference lists'}">${refs.rows.map(r => `<option value="n:${esc(r.name)}">${esc(r.name)}${r.members != null ? ` (${r.members})` : ''}</option>`).join('')}</optgroup>
        ${(refs.groups || []).length ? `<optgroup label="E-voting groups (not references)"><option value="g:*">Any e-voting group</option>${refs.groups.map(g => `<option value="g:${esc(g.name)}">${esc(g.name)} (${g.members})</option>`).join('')}</optgroup>` : ''}
        ${users.some(u => u.ref_count) ? `<optgroup label="Team member follow-up">${users.filter(u => u.ref_count).sort((a, b) => a.name.trim().localeCompare(b.name.trim(), 'en', { sensitivity: 'base' })).map(u => `<option value="u:${u.id}">${esc(u.name)} (${u.ref_count})</option>`).join('')}</optgroup>` : ''}</select>
      ${nameRangeRow(AM)}
    </div>
    <div id="summary" class="small muted"></div>
    <div class="card scroll"><table class="t"><thead><tr><th></th><th>Member</th><th>Booth</th><th>Reference</th><th>Status</th></tr></thead><tbody id="rows"></tbody></table></div>
    <div class="pager" id="pager"></div>`;
  const drawGroups = () => $$('#groups .tab').forEach(t => t.classList.toggle('on', t.dataset.g === AM.group));
  drawGroups();
  $$('#groups .tab').forEach(t => { t.onclick = () => { AM.group = t.dataset.g; if (AM.group === 'others' && !AM.ref.startsWith('g:')) { AM.ref = ''; $('#ref').value = ''; } AM.offset = 0; drawGroups(); load(); }; });
  $('#booth').value = AM.booth; $('#support').value = AM.support; $('#vote').value = AM.vote; $('#ref').value = AM.ref; $('#polldate').value = AM.polldate;
  ['booth', 'support', 'vote', 'ref', 'polldate'].forEach(k => { $('#' + k).onchange = e => {
    AM[k] = e.target.value; AM.offset = 0;
    if (k === 'ref' && AM.ref.startsWith('g:') && AM.group === 'referenced') { AM.group = ''; drawGroups(); }
    else if (k === 'ref' && AM.ref && !AM.ref.startsWith('g:') && AM.group === 'others') { AM.group = 'referenced'; drawGroups(); }
    load(); }; });
  wireNameRange(AM, () => load());
  let t;
  $('#q').oninput = e => { clearTimeout(t); t = setTimeout(() => { AM.q = e.target.value; AM.offset = 0; load(); }, 300); };
  async function load() {
    const p = new URLSearchParams({ scope: isAdmin ? 'all' : 'mine', refgroup: AM.group, q: AM.q, booth_id: AM.booth, support: AM.support, vote: AM.vote, polldate: AM.polldate, offset: AM.offset, limit: 50,
      name_from: AM.nameFrom, name_to: AM.nameTo });
    if (AM.ref.startsWith('n:')) p.set('ref_name', AM.ref.slice(2));
    if (AM.ref.startsWith('u:')) p.set('ref_user', AM.ref.slice(2));
    if (AM.ref.startsWith('g:')) p.set('egroup', AM.ref.slice(2));
    const d = await api('/api/members?' + p);
    const dayTxt = { '17-18': ' · Polling booths (17 or 18 Dec)', evoting: ' · E-voting' }[AM.polldate] || '';
    $('#summary').textContent = `${d.total} member${d.total === 1 ? '' : 's'}${AM.group === 'others' ? ' · Others (no named reference)' : ''}${dayTxt}${nameRangeTxt(AM)}`;
    $('#rows').innerHTML = d.rows.map(m => `<tr class="click" data-id="${m.id}"><td>${photo(m)}</td>
      <td><b>${esc(m.name)}</b><div class="small muted">${esc(m.membership_no)} · ${esc(m.mobile || '')}</div></td>
      <td class="small">${esc(m.booth_name || '—')}</td>
      <td class="small">${refList(m).map(r => `<span class="pill ref">${esc(r)}</span>`).join('') || (m.evoting_group ? '' : '<span class="muted">Others</span>')}${m.evoting_group ? `<div class="muted">E-voting group: ${esc(m.evoting_group)}</div>` : ''}${m.reference_names ? `<div class="muted">Team: ${esc(m.reference_names)}</div>` : ''}</td>
      <td>${statusPills(m)}${m.vote_status === 'Voted' ? '' : `<div style="margin-top:6px">${markVotedButton(m)}</div>`}</td></tr>`).join('')
      || '<tr><td colspan="5" class="muted">No members match.</td></tr>';
    $$('#rows tr[data-id]').forEach(tr => { tr.onclick = () => { location.hash = `#/m/${tr.dataset.id}`; }; });
    wireMarkVoted($('#rows'), d.rows, load);
    pager(d, off => { AM.offset = off; load(); });
  }
  await load();
}

// ---------- admin: references ----------
async function renderReferences() {
  const d = await api('/api/admin/references');
  const T = d.totals || {};
  const go = name => `#/admin/members?refname=${encodeURIComponent(name)}`;
  const canMail = S.me.role === 'super_admin';
  const cb = r => (canMail ? `<td style="width:28px"><input type="checkbox" class="refpick" value="${esc(r.name)}" aria-label="Select ${esc(r.name)}"></td>` : '');
  app.innerHTML = `
    <div class="row"><h1 class="grow">References</h1>${canMail ? '<button class="btn small" id="bulk-mail" disabled>Email selected</button>' : ''}</div>
    <div id="bulk-status"></div>
    <div class="kpis">
      <div class="kpi accent"><b>${n(T.referenced)}</b><span>Members with a reference</span></div>
      <div class="kpi"><b>${d.rows.length}</b><span>Reference names</span></div>
      <div class="kpi"><b>${n(T.others)}</b><span>Others (general list)</span></div>
      <div class="kpi"><b>${n(T.others_voted)}</b><span>Others voted</span></div>
    </div>
    <h2>By reference <span class="small muted">· from Reference 1-3 in the member list</span></h2>
    <div class="card scroll"><table class="t"><thead><tr>${canMail ? '<th style="width:28px"><input type="checkbox" id="refpick-all" aria-label="Select all references"></th>' : ''}<th>Reference</th><th class="num">Members</th><th class="num">Committed</th><th class="num">Voted</th><th>Turnout</th><th class="num">1st pref</th></tr></thead>
      <tbody>${d.rows.map(r => `<tr class="click" data-name="${esc(r.name)}">${cb(r)}<td><b>${esc(r.name)}</b></td><td class="num">${r.members}</td>
        <td class="num">${n(r.committed)}</td><td class="num">${n(r.voted)}</td>
        <td style="width:110px"><div class="bar"><i style="width:${pct(r.voted, r.members)}%"></i></div><div class="small muted">${pct(r.voted, r.members)}%</div></td>
        <td class="num">${n(r.first_pref)}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">No references yet. Import the member list with Reference 1-3.</td></tr>'}</tbody>
      ${d.rows.length ? `<tfoot><tr style="border-top:2px solid #d1d5db;background:#f9fafb">${canMail ? '<td></td>' : ''}<td><b>Total · all references</b></td><td class="num"><b>${n(T.referenced)}</b></td>
        <td class="num"><b>${n(T.ref_committed)}</b></td><td class="num"><b>${n(T.ref_voted)}</b></td>
        <td style="width:110px"><div class="bar"><i style="width:${pct(T.ref_voted, T.referenced)}%"></i></div><div class="small muted">${pct(T.ref_voted, T.referenced)}%</div></td>
        <td class="num"><b>${n(T.ref_first_pref)}</b></td></tr></tfoot>` : ''}</table></div>
    ${(() => { const sum = d.rows.reduce((s, r) => s + n(r.members), 0);
      return d.rows.length && sum !== n(T.referenced) ? `<p class="small muted" style="margin-top:-4px">Total counts each member once. Adding up the rows gives ${sum}, because some members have more than one reference.</p>` : ''; })()}
    <div class="card row"><div class="grow"><b>Others</b><div class="small muted">Members whose reference is "Others" — the general list, kept separate.</div></div>
      <a class="btn small" href="#/admin/members?group=others">Open Others (${n(T.others)})</a></div>`;
  $$('tr[data-name]').forEach(tr => { tr.onclick = e => { if (e.target.closest('.refpick')) return; location.hash = go(tr.dataset.name); }; });
  if (canMail) wireBulkMail(d.rows);
}

// ---------- bulk email to the members of the selected references (super admin) ----------
function wireBulkMail(rows) {
  const picks = () => $$('.refpick').filter(x => x.checked).map(x => x.value);
  const btn = $('#bulk-mail');
  const sync = () => { const p = picks(); btn.disabled = !p.length; btn.textContent = p.length ? `Email selected (${p.length})` : 'Email selected';
    const all = $('#refpick-all'); if (all) { all.checked = p.length === rows.length; all.indeterminate = p.length > 0 && p.length < rows.length; } };
  $$('.refpick').forEach(x => { x.onclick = e => e.stopPropagation(); x.onchange = sync; });
  const all = $('#refpick-all'); if (all) all.onchange = () => { $$('.refpick').forEach(x => { x.checked = all.checked; }); sync(); };
  btn.onclick = () => openBulkMail(picks());
  pollBulk();
}
async function pollBulk() {
  const box = $('#bulk-status'); if (!box) return;
  let st; try { st = await api('/api/admin/bulk-email/status'); } catch { return; }
  if (!st || !st.id) { box.innerHTML = ''; return; }
  const t = S.templates.find(x => x.key === st.key);
  const doneTxt = st.done ? (st.stopped ? 'Stopped' : st.error ? 'Stopped with errors' : 'Finished') : 'Sending…';
  box.innerHTML = `<div class="card"><div class="row"><div class="grow"><b>Bulk email · ${esc(t ? (t.subject || st.key) : st.key)}</b>
      <div class="small muted">${doneTxt} · ${n(st.sent)} sent${st.failed ? ` · ${n(st.failed)} failed` : ''} of ${n(st.total)}</div>
      ${st.error ? `<div class="small" style="color:#b91c1c">${esc(st.error)}</div>` : ''}</div>
      ${!st.done ? '<button class="btn small" id="bulk-stop">Stop</button>' : ''}</div>
    <div class="bar" style="margin-top:8px"><i style="width:${pct(st.sent + st.failed, st.total)}%"></i></div></div>`;
  const stop = $('#bulk-stop');
  if (stop) stop.onclick = async () => { if (confirm('Stop sending? Emails already sent stay sent.')) { await api('/api/admin/bulk-email/stop', { method: 'POST' }); pollBulk(); } };
  if (!st.done && location.hash === '#/admin/references') setTimeout(pollBulk, 2000);
}
async function openBulkMail(refs) {
  const tpls = S.templates.filter(t => t.key.endsWith('_email') && t.lang === 'en');
  const label = { reminder_email: 'Email reminder', thankyou_email: 'Thank-you email', gratitude_email: 'Heartfelt thanks for support' };
  const card = modal(`<h2 style="margin-top:0">Email ${refs.length} reference list${refs.length === 1 ? '' : 's'}</h2>
    <p class="small muted" style="margin-top:-6px">${esc(refs.slice(0, 8).join(', '))}${refs.length > 8 ? ` and ${refs.length - 8} more` : ''}</p>
    <label class="field"><span>1. Choose a template</span><select id="bm-tpl"><option value="">— Select template —</option>
      ${tpls.map(t => `<option value="${t.key}">${esc(label[t.key] || t.key)} — ${esc(t.subject || '')}</option>`).join('')}</select></label>
    <label class="row small" style="gap:6px;margin:6px 0"><input type="checkbox" id="bm-skip" checked> Skip people who already got this template</label>
    <div id="bm-prev" class="small muted">Choose a template to see who will get it.</div>
    <div class="row" style="margin-top:12px;justify-content:flex-end"><button class="btn small" data-close>Cancel</button><button class="btn small primary" id="bm-send" disabled>Send</button></div>`);
  const q = sel => card.querySelector(sel);
  let last = null;
  const preview = async () => {
    const key = q('#bm-tpl').value; const send = q('#bm-send'); send.disabled = true; last = null;
    if (!key) { q('#bm-prev').innerHTML = 'Choose a template to see who will get it.'; return; }
    q('#bm-prev').innerHTML = 'Counting…';
    try {
      const p = await api('/api/admin/bulk-email/preview', { method: 'POST', body: { refs, key, skipSent: q('#bm-skip').checked } });
      last = { key, p };
      const skipped = [[p.noEmail, 'no or invalid email'], [p.optedOut, 'opted out'], [p.dupes, 'duplicate email'], [p.alreadySent, 'already got this template']]
        .filter(x => x[0]).map(x => `${n(x[0])} ${x[1]}`).join(' · ');
      q('#bm-prev').innerHTML = `<div class="card" style="margin:6px 0;padding:10px"><b>${n(p.recipients)} will get this email</b> <span class="muted">of ${n(p.members)} members</span>
          ${skipped ? `<div class="muted">Not sent: ${skipped}</div>` : ''}
          ${!p.mailEnabled ? '<div style="color:#b91c1c">Email sending is not set up on the server.</div>' : ''}
          ${p.running ? '<div style="color:#b91c1c">Another bulk email is still sending. Wait for it to finish.</div>' : ''}</div>
        <div class="muted">2. Check the email${p.sample.to ? ' (as it will look for ' + esc(p.sample.to) + ')' : ''}:</div>
        <div class="card" style="margin:6px 0;padding:10px;max-height:220px;overflow:auto;white-space:pre-wrap;color:#111"><b>${esc(p.sample.subject)}</b>

${esc(p.sample.body)}</div>`;
      send.disabled = !(p.recipients && p.mailEnabled && !p.running);
      send.textContent = p.recipients ? `Send to ${n(p.recipients)}` : 'Send';
    } catch (e) { q('#bm-prev').innerHTML = `<span style="color:#b91c1c">${esc(e.message)}</span>`; }
  };
  q('#bm-tpl').onchange = preview; q('#bm-skip').onchange = preview;
  q('#bm-send').onclick = async () => {
    if (!last) return;
    if (!confirm(`Send "${last.p.sample.subject}" to ${last.p.recipients} people now? This cannot be undone.`)) return;
    try {
      await api('/api/admin/bulk-email', { method: 'POST', body: { refs, key: last.key, skipSent: q('#bm-skip').checked } });
      closeModal(); toast('Sending started.'); pollBulk();
    } catch (e) { toast(e.message); }
  };
}

async function renderAdminMember(idParam) {
  const isNew = idParam === 'new';
  if (isNew && S.me.role !== 'super_admin') { location.hash = '#/admin/members'; return; }
  const [booths, users] = await Promise.all([loadBooths(), loadUsers()]);
  const m = isNew ? { references: [], support_status: 'Unknown' } : await api(`/api/members/${idParam}`);
  const refs = m.references.map(r => ({ user_id: r.user_id, relation: r.relation || '' }));
  const f = (name, label, type = 'text') => `<label class="field"><span>${label}</span><input name="${name}" type="${type}" value="${esc(m[name] || '')}"></label>`;
  app.innerHTML = `
    <div class="row" style="margin-bottom:8px"><a class="btn small" href="#/admin/members">← Members</a>${!isNew ? `<a class="btn small" href="#/m/${m.id}">Open member card</a>` : ''}</div>
    <h1>${isNew ? 'Add member' : 'Edit ' + esc(m.name)}</h1>
    <form id="mf" class="card">
      <div class="grid2">${f('membership_no', 'Membership No.')}${f('name', 'Name')}${f('category', 'ACS/FCS')}${f('member_no', 'Member No.')}
        ${f('email', 'Email', 'email')}${f('mobile', 'Mobile No.', 'tel')}${f('in_practice', 'In Practice')}${f('photo_url', 'Photo URL', 'text')}
        ${f('city', 'City')}${f('state', 'State')}${f('pincode', 'PIN')}</div>
      <div class="grid2">${f('ref1', 'Reference 1')}${f('ref2', 'Reference 2')}${f('ref3', 'Reference 3')}${f('evoting_group', 'E-voting group')}</div>
      <p class="small muted" style="margin-top:-4px">Leave the references empty for "Others" (general list).</p>
      <label class="field"><span>Designation / Organisation / Address</span><textarea name="designation" style="min-height:60px">${esc(m.designation || '')}</textarea></label>
      <label class="field"><span>Polling booth / e-voting group</span><select name="booth_id"><option value="">— None —</option>
        ${booths.map(b => `<option value="${b.id}" ${b.id === m.booth_id ? 'selected' : ''}>${esc(b.name)}${b.kind === 'evoting' ? ' (e-voting)' : ''}</option>`).join('')}</select></label>
      <div class="grid2">
        <label class="field"><span>Support status</span><select name="support_status">${['Committed', 'Leaning', 'Unknown', 'Not with us', 'Wrong number'].map(s => `<option ${s === m.support_status ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
        <label class="field" style="display:flex;gap:8px;align-items:center;margin-top:22px"><input type="checkbox" name="opted_out" ${m.opted_out ? 'checked' : ''}> Opted out of email</label>
      </div>
      <label class="field"><span>Notes</span><textarea name="notes" style="min-height:70px">${esc(m.notes || '')}</textarea></label>
      <h2>References</h2><div id="refs"></div>
      <button type="button" class="btn small" id="addref">+ Add reference</button>
      <div class="row" style="margin-top:16px"><button class="btn primary grow" type="submit">Save</button>
        ${!isNew ? '<button type="button" class="btn danger" id="del">Delete member</button>' : ''}</div>
    </form>`;
  const teamOpts = sel => users.filter(u => u.active).map(u => `<option value="${u.id}" ${u.id === sel ? 'selected' : ''}>${esc(u.name)}</option>`).join('');
  const drawRefs = () => {
    $('#refs').innerHTML = refs.map((r, i) => `<div class="row" style="margin-bottom:6px">
      <select data-i="${i}" class="ref-user grow"><option value="">Choose team member…</option>${teamOpts(r.user_id)}</select>
      <input data-i="${i}" class="ref-rel grow" type="text" placeholder="Relation (colleague, batchmate…)" value="${esc(r.relation)}">
      <button type="button" class="btn small danger" data-rm="${i}">✕</button></div>`).join('') || '<p class="small muted">No references yet.</p>';
    $$('.ref-user').forEach(s => { s.onchange = () => { refs[s.dataset.i].user_id = Number(s.value) || null; }; });
    $$('.ref-rel').forEach(s => { s.oninput = () => { refs[s.dataset.i].relation = s.value; }; });
    $$('[data-rm]').forEach(b => { b.onclick = () => { refs.splice(Number(b.dataset.rm), 1); drawRefs(); }; });
  };
  drawRefs();
  $('#addref').onclick = () => { refs.push({ user_id: null, relation: '' }); drawRefs(); };
  $('#mf').onsubmit = async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const body = Object.fromEntries(['ref1', 'ref2', 'ref3', 'membership_no', 'category', 'member_no', 'in_practice', 'designation', 'name', 'email', 'mobile', 'city', 'state', 'pincode', 'photo_url', 'booth_id', 'support_status', 'notes'].map(k => [k, fd.get(k)]));
    body.opted_out = !!fd.get('opted_out');
    body.references = refs.filter(r => r.user_id);
    try {
      if (isNew) { const r = await api('/api/admin/members', { method: 'POST', body }); toast('Member added.'); location.hash = `#/admin/m/${r.id}`; }
      else { await api(`/api/admin/members/${m.id}`, { method: 'PUT', body }); toast('Saved.'); renderAdminMember(m.id); }
    } catch (err) { toast(err.message, true); }
  };
  if ($('#del')) $('#del').onclick = async () => {
    if (!confirm(`Delete ${m.name} permanently?`)) return;
    try { await api(`/api/admin/members/${m.id}`, { method: 'DELETE' }); toast('Deleted.'); location.hash = '#/admin/members'; }
    catch (err) { toast(err.message, true); }
  };
}

// ---------- admin: booths & cities ----------
async function renderBooths() {
  // Team logins get the same list, read only: no editing and no e-voting moves.
  const isAdmin = S.me.isAdmin;
  const [booths, cities] = await Promise.all([loadBooths(true), isAdmin ? api('/api/admin/cities') : []]);
  const small = cities.filter(c => c.members < 100 && c.evoting < c.members);
  const mine = new Set(S.me.booths.map(b => b.id));
  app.innerHTML = `
    <div class="row"><h1 class="grow">Booths and e-voting</h1>${isAdmin ? '<button class="btn primary small" id="add">Add booth</button>' : ''}</div>
    <div class="card scroll"><table class="t"><thead><tr><th>Booth No.</th><th>Venue</th><th>Type</th><th>Address</th><th class="num">Members</th><th>Team</th></tr></thead>
      <tbody>${booths.map(b => `<tr class="${isAdmin ? 'click' : ''}" data-id="${b.id}"><td><b>${esc(b.code || '—')}</b></td><td><b>${esc(b.venue || (b.kind === 'evoting' ? b.name : '') || '—')}</b>${mine.has(b.id) ? ' <span class="pill mine">My booth</span>' : ''}</td>
        <td>${b.kind === 'evoting' ? '<span class="pill ev">E-voting</span>' : '<span class="pill">Booth</span>'}<div class="small muted">${esc(b.region)}</div></td>
        <td class="small">${esc([b.address, b.city, b.state, b.pincode].filter(Boolean).join(', ') || '—')}</td><td class="num">${b.member_count}</td><td class="small">${esc(b.team_names || '—')}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No booths yet. Import the booth list or add one.</td></tr>'}</tbody></table></div>
    ${isAdmin ? `<h2>Cities with fewer than 100 members</h2>
    <p class="small muted">Members in these cities vote by e-voting. Moving a city puts all its members into an "E-voting: City" group, which you then assign to a coordinator in Team.</p>
    <div class="card scroll"><table class="t"><thead><tr><th>City</th><th class="num">Members</th><th class="num">Already e-voting</th><th></th></tr></thead>
      <tbody>${small.map(c => `<tr><td>${esc(c.city)}</td><td class="num">${c.members}</td><td class="num">${n(c.evoting)}</td>
        <td class="num"><button class="btn small" data-city="${esc(c.city)}">Move to e-voting</button></td></tr>`).join('') || '<tr><td colspan="4" class="muted">None pending.</td></tr>'}</tbody></table></div>` : ''}`;
  if (!isAdmin) return;
  $('#add').onclick = () => boothModal({});
  $$('tr[data-id]').forEach(tr => { tr.onclick = () => boothModal(booths.find(b => b.id === Number(tr.dataset.id))); });
  $$('[data-city]').forEach(b => {
    b.onclick = async () => {
      if (!confirm(`Move all members of ${b.dataset.city} to e-voting?`)) return;
      try { const r = await api('/api/admin/cities/evoting', { method: 'POST', body: { city: b.dataset.city } }); toast(`${r.moved} members moved to e-voting.`); renderBooths(); }
      catch (e) { toast(e.message, true); }
    };
  });
}

function boothModal(b) {
  const card = modal(`<h2 style="margin-top:0">${b.id ? 'Edit booth' : 'Add booth'}</h2>
    <form id="bf">
      <div class="grid2"><label class="field"><span>Booth No. (unique)</span><input name="code" type="text" value="${esc(b.code || '')}"></label>
        <label class="field"><span>Venue</span><input name="venue" type="text" value="${esc(b.venue || (b.kind === 'evoting' ? b.name : '') || '')}"></label></div>
      <label class="field"><span>Address</span><textarea name="address" style="min-height:70px">${esc(b.address || '')}</textarea></label>
      <div class="grid2"><label class="field"><span>City</span><input name="city" type="text" value="${esc(b.city || '')}"></label>
        <label class="field"><span>State</span><input name="state" type="text" value="${esc(b.state || '')}"></label></div>
      <label class="field"><span>PIN</span><input name="pincode" type="text" inputmode="numeric" value="${esc(b.pincode || '')}"></label>
      <div class="grid2"><label class="field"><span>Region</span><select name="region"><option ${b.region !== 'Outside Delhi' ? 'selected' : ''}>Delhi</option><option ${b.region === 'Outside Delhi' ? 'selected' : ''}>Outside Delhi</option></select></label>
        <label class="field"><span>Type</span><select name="kind"><option value="booth">Polling booth</option><option value="evoting" ${b.kind === 'evoting' ? 'selected' : ''}>E-voting group</option></select></label></div>
      <div class="row"><button class="btn primary grow" type="submit">Save</button>${b.id ? '<button type="button" class="btn danger" id="bdel">Delete</button>' : ''}<button type="button" class="btn" data-close>Cancel</button></div>
    </form>`);
  card.querySelector('#bf').onsubmit = async e => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    try {
      await api(b.id ? `/api/admin/booths/${b.id}` : '/api/admin/booths', { method: b.id ? 'PUT' : 'POST', body });
      closeModal(); toast('Booth saved.'); renderBooths();
    } catch (err) { toast(err.message, true); }
  };
  const del = card.querySelector('#bdel');
  if (del) del.onclick = async () => {
    if (!confirm('Delete this booth?')) return;
    try { await api(`/api/admin/booths/${b.id}`, { method: 'DELETE' }); closeModal(); toast('Deleted.'); renderBooths(); }
    catch (err) { toast(err.message, true); }
  };
}

// ---------- admin: team ----------
async function renderTeam() {
  const [users, booths, refs] = await Promise.all([loadUsers(true), loadBooths(true), api('/api/admin/references')]);
  const roleName = { super_admin: 'Super admin', admin: 'Admin', team: 'Team' };
  app.innerHTML = `
    <div class="row"><h1 class="grow">Team</h1>${S.me.role === 'super_admin' ? '<a class="btn small" href="/api/admin/users/export" download>Export users</a> ' : ''}<button class="btn primary small" id="add">Add team member</button></div>
    <p class="small muted">A team member can be posted at booths, coordinate e-voting cities, and follow reference lists — all on one login.</p>
    <div class="card scroll"><table class="t"><thead><tr><th>Name</th><th>Role</th><th>Booths / e-voting</th><th>Reference lists</th><th class="num">Reference voters</th></tr></thead>
      <tbody>${users.map(u => `<tr class="click" data-id="${u.id}"><td><b>${esc(u.name)}</b>${u.active ? '' : ' <span class="pill">Disabled</span>'}<div class="small muted">${esc(u.username)} · ${esc(u.mobile || '')}</div></td>
        <td>${roleName[u.role]}</td><td class="small">${esc(u.booth_names || '—')}</td><td class="small">${u.ref_names.length ? u.ref_names.map(r => `<span class="pill ref">${esc(r)}</span>`).join('') : '—'}</td><td class="num">${u.ref_count}</td></tr>`).join('')}</tbody></table></div>`;
  $('#add').onclick = () => userModal({ active: 1, role: 'team', ref_names: [] }, booths, refs.rows);
  $$('tr[data-id]').forEach(tr => { tr.onclick = () => userModal(users.find(u => u.id === Number(tr.dataset.id)), booths, refs.rows); });
}

function userModal(u, booths, refRows) {
  const assigned = new Set(String(u.booth_ids || '').split(',').filter(Boolean).map(Number));
  const lc = x => String(x).trim().toLowerCase();
  const myRefs = new Set((u.ref_names || []).map(lc));
  // Every reference name in the member list, plus any saved list no longer in it (so saving doesn't drop it silently).
  const refNames = refRows.map(r => ({ name: r.name.trim(), members: r.members }));
  (u.ref_names || []).forEach(r => { if (!refNames.some(x => lc(x.name) === lc(r))) refNames.push({ name: r, members: 0 }); });
  const superA = S.me.role === 'super_admin';
  const card = modal(`<h2 style="margin-top:0">${u.id ? 'Edit ' + esc(u.name) : 'Add team member'}</h2>
    <form id="uf">
      <div class="grid2"><label class="field"><span>Full name</span><input name="name" type="text" value="${esc(u.name || '')}" required></label>
        <label class="field"><span>Username (small letters)</span><input name="username" type="text" autocapitalize="none" spellcheck="false" value="${esc(u.username || '')}" ${u.id ? 'disabled' : 'required'}></label>
        <label class="field"><span>Mobile</span><input name="mobile" type="tel" value="${esc(u.mobile || '')}"></label>
        <label class="field"><span>Role</span><select name="role" ${superA ? '' : 'disabled'}>
          <option value="team" ${u.role === 'team' ? 'selected' : ''}>Team member</option><option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Admin</option><option value="super_admin" ${u.role === 'super_admin' ? 'selected' : ''}>Super admin</option></select></label>
        ${!u.id || superA ? `<label class="field"><span>${u.id ? 'Reset password (leave blank to keep)' : 'Password (8+ characters)'}</span><input name="password" type="text" autocomplete="new-password" ${u.id ? '' : 'required'}></label>` : ''}</div>
      ${u.id ? `<label class="field" style="display:flex;gap:8px;align-items:center"><input type="checkbox" name="active" ${u.active ? 'checked' : ''}> Login active</label>` : ''}
      <label class="field"><span>Assigned booths and e-voting groups</span><input type="search" id="bfilter" placeholder="Filter booths…"></label>
      <div class="checklist" id="blist">${booths.map(b => `<label data-name="${esc(b.name.toLowerCase())}"><input type="checkbox" value="${b.id}" ${assigned.has(b.id) ? 'checked' : ''}> ${esc(b.name)}${b.kind === 'evoting' ? ' <span class="pill ev">E-voting</span>' : ''}</label>`).join('') || '<p class="small muted">No booths yet.</p>'}</div>
      <label class="field" style="margin-top:12px"><span>Reference lists (their voters show in My list → My references)</span><input type="search" id="rfilter" placeholder="Filter reference lists…"></label>
      <div class="checklist" id="rlist">${refNames.map(r => `<label data-name="${esc(lc(r.name))}"><input type="checkbox" value="${esc(r.name)}" ${myRefs.has(lc(r.name)) ? 'checked' : ''}> ${esc(r.name)} <span class="small muted">(${n(r.members)})</span></label>`).join('') || '<p class="small muted">No reference lists yet. Import the member list with Reference 1-3.</p>'}</div>
      <div class="row" style="margin-top:12px"><button class="btn primary grow" type="submit">Save</button>${u.id && superA && u.id !== S.me.id ? '<button type="button" class="btn danger" id="udel">Delete user</button>' : ''}<button type="button" class="btn" data-close>Cancel</button></div>
    </form>`);
  const un = card.querySelector('input[name=username]');
  if (!u.id) un.oninput = () => { const p = un.selectionStart; un.value = un.value.toLowerCase().replace(/\s/g, ''); un.setSelectionRange(p, p); };
  const del = card.querySelector('#udel');
  if (del) del.onclick = async () => {
    if (!confirm(`Delete the login of ${u.name} (${u.username})? They can no longer log in. Votes they confirmed stay recorded. This cannot be undone.`)) return;
    try { await api(`/api/admin/users/${u.id}`, { method: 'DELETE' }); closeModal(); toast('User deleted.'); S.users = null; renderTeam(); }
    catch (err) { toast(err.message, true); }
  };
  const filterList = (input, list) => { card.querySelector(input).oninput = e => {
    const q = e.target.value.toLowerCase();
    $$(list + ' label').forEach(l => { l.style.display = l.dataset.name.includes(q) ? '' : 'none'; });
  }; };
  filterList('#bfilter', '#blist');
  filterList('#rfilter', '#rlist');
  card.querySelector('#uf').onsubmit = async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const body = { name: fd.get('name'), mobile: fd.get('mobile'), password: fd.get('password') || undefined,
      booth_ids: $$('#blist input:checked').map(i => Number(i.value)), ref_names: $$('#rlist input:checked').map(i => i.value) };
    if (superA) body.role = fd.get('role');
    if (u.id) body.active = !!fd.get('active'); else body.username = String(fd.get('username')).trim().toLowerCase();
    try {
      await api(u.id ? `/api/admin/users/${u.id}` : '/api/admin/users', { method: u.id ? 'PUT' : 'POST', body });
      closeModal(); toast('Saved.'); S.users = null; renderTeam();
    } catch (err) { toast(err.message, true); }
  };
}

// ---------- admin: import ----------
function renderImport() {
  const box = (type, title, cols, note) => `<div class="card"><h2 style="margin-top:0">${title}</h2>
    <p class="small muted">Excel (.xlsx) or CSV, first row = column headings. Columns: ${cols}</p>${note ? `<p class="small">${note}</p>` : ''}
    <div class="row"><input type="file" accept=".xlsx,.csv" id="f-${type}" class="grow"><button class="btn primary small" data-type="${type}">Upload</button></div>
    <div id="r-${type}" class="small" style="margin-top:8px"></div></div>`;
  app.innerHTML = `<h1>Import data</h1>
    <div class="notice" style="margin-bottom:10px">Import booths first, then team logins (in Team), then members, then references. Re-importing updates records by membership number — vote confirmations are never overwritten.</div>
    ${box('booths', '1. Booth master', '<b>Booth No.</b> (unique), Venue, Address, City, State, PIN. Optional: Region (Delhi / Outside Delhi — worked out from City if left out), Type (booth / e-voting).',
      'Re-importing updates each booth by its Booth No.')}
    ${box('members', '2. NIRC member list', '<b>Name</b>, Mobile No., Reference 1, Reference 2, Reference 3, <b>Membership No.</b>, Email, ACS/FCS, Member No., In Practice, State, City, PIN, Voting Mode (Physical / E-voting), Booth No., Booth Venue, Member Photos URL. Optional: Designation / Organisation / Address, Support Status.',
      'Membership No. is the unique key: re-importing updates the member, never adds a second copy. Reference 1-3 are saved as written; "Others" means no named reference (general list). A reference that is a team member\'s username, full name or mobile also puts the member on that person\'s list. Each member is linked to their booth by Booth No. from the booth master. Numbers not found there are listed after the import — add those booths, then import the members again.')}
    ${box('references', '3. References', '<b>Membership number</b>, <b>Reference</b> (team member\'s username or full name; several separated by commas), Relation.')}`;
  $$('button[data-type]').forEach(b => {
    b.onclick = async () => {
      const type = b.dataset.type;
      const file = $(`#f-${type}`).files[0];
      const out = $(`#r-${type}`);
      if (!file) return toast('Choose a file first.', true);
      const fd = new FormData(); fd.append('file', file);
      b.disabled = true; out.textContent = 'Importing…';
      try {
        const r = await api(`/api/admin/import/${type}`, { method: 'POST', body: fd });
        const parts = [`${r.rows} rows read`];
        ['created', 'updated', 'added', 'skipped', 'remoteSkipped', 'duplicates', 'refsAdded', 'noBooth', 'unknownMembers'].forEach(k => { if (r[k]) parts.push(`${r[k]} ${k.replace(/([A-Z])/g, ' $1').toLowerCase()}`); });
        out.innerHTML = `<div class="notice good">${esc(parts.join(' · '))}</div>${r.unknownRefs && r.unknownRefs.length ? `<p>Not matched to a team login: ${esc(r.unknownRefs.slice(0, 30).join(', '))}${r.unknownRefs.length > 30 ? '…' : ''}</p>` : ''}${r.unknownBooths && r.unknownBooths.length ? `<p>Booth No. not in the booth master (members left without a booth): ${esc(r.unknownBooths.slice(0, 30).join(', '))}${r.unknownBooths.length > 30 ? '…' : ''}</p>` : ''}${r.duplicateNos && r.duplicateNos.length ? `<p><b>Membership No. repeated in the file</b> (first row kept, repeats skipped): ${esc(r.duplicateNos.slice(0, 30).join(', '))}${r.duplicateNos.length > 30 ? '…' : ''}</p>` : ''}${r.duplicateBoothNos && r.duplicateBoothNos.length ? `<p>Repeated Booth No. in the file (later rows skipped): ${esc(r.duplicateBoothNos.slice(0, 30).join(', '))}</p>` : ''}`;
        S.booths = null; S.users = null;
      } catch (e) {
        out.innerHTML = `<div class="notice">${esc(e.message)}${e.data && e.data.found ? '<br>Headings found: ' + esc(e.data.found.join(', ')) : ''}</div>`;
      }
      b.disabled = false;
    };
  });
}

// ---------- admin: message templates ----------
async function renderTemplates() {
  const label = { reminder_whatsapp: 'WhatsApp reminder — booth voters', reminder_evoting_whatsapp: 'WhatsApp reminder — e-voting members', thankyou_whatsapp: 'WhatsApp thank-you', reminder_email: 'Email reminder', thankyou_email: 'Automatic thank-you email', gratitude_email: 'Email — heartfelt thanks for support (Email thanks button)' };
  const st = await api('/api/admin/settings').catch(() => ({ autoEmail: true, mailEnabled: true }));
  app.innerHTML = `<h1>Messages</h1>
    <div class="card row" id="auto-email-card"><div class="grow"><b>Automatic thank-you email</b>
        <div class="small muted" id="auto-email-txt"></div></div>
      <button class="btn small" id="auto-email-btn" role="switch"></button></div>
    <p class="small muted">Placeholders: {name} member's name · {booth} booth name · {booth_address} booth address · {poll_date} polling day ("17 or 18 Dec" for booth voters, "the e-voting window" for e-voting) · {sender} the team member sending it. Team members cannot edit these.</p>
    <form id="tf">${S.templates.map((t, i) => `<div class="card"><b>${label[t.key] || t.key}</b> <span class="pill">${t.lang === 'hi' ? 'हिंदी' : 'English'}</span>
      ${t.key.endsWith('_email') ? `<label class="field" style="margin-top:8px"><span>Subject</span><input type="text" data-i="${i}" data-f="subject" value="${esc(t.subject || '')}"></label>` : ''}
      <label class="field" style="margin-top:8px"><span>Message</span><textarea data-i="${i}" data-f="body">${esc(t.body)}</textarea></label></div>`).join('')}
      <button class="btn primary block" type="submit">Save messages</button></form>`;
  const paint = s => {
    const b = $('#auto-email-btn'); b.textContent = s.autoEmail ? 'ON' : 'OFF'; b.className = 'btn small ' + (s.autoEmail ? 'primary' : '');
    b.setAttribute('aria-checked', s.autoEmail ? 'true' : 'false'); b.dataset.on = s.autoEmail ? '1' : '0';
    $('#auto-email-txt').innerHTML = (s.autoEmail
      ? 'ON: the "Automatic thank-you email" message below is sent to the member when their vote is marked.'
      : 'OFF: no email is sent automatically. Emails go out only when sent by hand (Email buttons, bulk email on References).')
      + (s.mailEnabled ? '' : ' <span style="color:#b91c1c">Email sending is not set up on the server.</span>');
  };
  paint(st);
  $('#auto-email-btn').onclick = async () => {
    const on = $('#auto-email-btn').dataset.on !== '1';
    if (!confirm(on ? 'Turn automatic thank-you emails ON?' : 'Turn automatic thank-you emails OFF? Only manual emails will be sent.')) return;
    try { paint(await api('/api/admin/settings/auto-email', { method: 'PUT', body: { on } })); toast(on ? 'Automatic email is ON.' : 'Automatic email is OFF.'); }
    catch (err) { toast(err.message, true); }
  };
  $('#tf').onsubmit = async e => {
    e.preventDefault();
    const list = S.templates.map(t => ({ ...t }));
    $$('#tf [data-i]').forEach(el => { list[el.dataset.i][el.dataset.f] = el.value; });
    try { await api('/api/admin/templates', { method: 'PUT', body: list }); S.templates = await api('/api/templates'); toast('Messages saved.'); }
    catch (err) { toast(err.message, true); }
  };
}

// ---------- account ----------
function renderAccount() {
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  app.innerHTML = `<h1>Account</h1>
    <div class="card"><b>${esc(S.me.name)}</b><div class="muted small">${esc(S.me.username)} · ${S.me.isAdmin ? (S.me.role === 'super_admin' ? 'Super admin' : 'Admin') : 'Team member'}</div></div>
    <div class="card"><h2 style="margin-top:0">Install on your phone</h2>
      <p class="small">${ios ? 'In Safari, tap the Share button, then <b>Add to Home Screen</b>.' : 'In Chrome, open the ⋮ menu and tap <b>Install app</b> or <b>Add to Home screen</b>.'} The app then opens full-screen from its own icon.</p></div>
    <form class="card" id="pf"><h2 style="margin-top:0">Change password</h2>
      <label class="field"><span>Current password</span><input type="password" name="current" autocomplete="current-password" required></label>
      <label class="field"><span>New password (8+ characters)</span><input type="password" name="next" autocomplete="new-password" required></label>
      <button class="btn primary" type="submit">Update password</button></form>
    <button class="btn danger block" id="logout">Sign out</button>`;
  $('#pf').onsubmit = async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try { await api('/api/me/password', { method: 'POST', body: { current: fd.get('current'), next: fd.get('next') } }); toast('Password updated.'); e.target.reset(); }
    catch (err) { toast(err.message, true); }
  };
  $('#logout').onclick = signOut;
}

// ---------- start ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
route().then(flushQueue);
