'use strict';
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { db } = require('./db');

const COOKIE = 'nirc_sid';
const IDLE_HOURS = Number(process.env.SESSION_IDLE_HOURS || 72);

function parseCookies(header) {
  const out = {};
  (header || '').split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

function createSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id) VALUES (?,?)').run(token, userId);
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie',
    `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${IDLE_HOURS * 3600}${secure}`);
}

function destroySession(req, res) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
}

function loadUser(req, res, next) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return next();
  const row = db.prepare(`
    SELECT u.id, u.name, u.username, u.role, u.active, u.mobile, s.last_seen
    FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`).get(token);
  if (!row || !row.active) return next();
  const idleMs = Date.now() - Date.parse(row.last_seen + 'Z');
  if (idleMs > IDLE_HOURS * 3600 * 1000) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return next();
  }
  db.prepare("UPDATE sessions SET last_seen = datetime('now') WHERE token = ?").run(token);
  req.user = { id: row.id, name: row.name, username: row.username, role: row.role, mobile: row.mobile };
  next();
}

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please log in.' });
  next();
}

function isAdmin(user) {
  return user && (user.role === 'admin' || user.role === 'super_admin');
}

function requireAdmin(req, res, next) {
  if (!isAdmin(req.user)) return res.status(403).json({ error: 'Admins only.' });
  next();
}

// Simple in-memory login throttle: 8 attempts per 15 minutes per IP+username.
const attempts = new Map();
function throttle(key) {
  const now = Date.now();
  const list = (attempts.get(key) || []).filter(t => now - t < 15 * 60 * 1000);
  list.push(now);
  attempts.set(key, list);
  return list.length > 8;
}

function hashPassword(pw) { return bcrypt.hashSync(pw, 10); }
function checkPassword(pw, hash) { return bcrypt.compareSync(pw, hash); }

module.exports = {
  createSession, destroySession, loadUser, requireAuth, requireAdmin, isAdmin,
  throttle, hashPassword, checkPassword,
};
