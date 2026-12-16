'use strict';
// Creates (or resets) the super admin login.
// Usage: npm run create-admin -- <username> <password> "<Full name>"
require('dotenv').config();
const { db } = require('../src/db');
const { hashPassword } = require('../src/auth');

const [rawUsername, password, ...nameParts] = process.argv.slice(2);
const username = String(rawUsername || '').trim().toLowerCase();
const name = nameParts.join(' ') || 'CS Suman Kumar Jha';
if (!username || !password || password.length < 8) {
  console.error('Usage: npm run create-admin -- <username> <password (8+ chars)> "<Full name>"');
  process.exit(1);
}
const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
if (existing) {
  db.prepare("UPDATE users SET password_hash = ?, role = 'super_admin', active = 1, name = ? WHERE id = ?")
    .run(hashPassword(password), name, existing.id);
  console.log(`Updated super admin "${username}".`);
} else {
  db.prepare("INSERT INTO users (name, username, password_hash, role) VALUES (?,?,?,'super_admin')")
    .run(name, username, hashPassword(password));
  console.log(`Created super admin "${username}".`);
}
