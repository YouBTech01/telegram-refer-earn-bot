'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const { DATA_DIR, getDb, ensureDataDir } = require('../database/db');
const { getSessionSecret } = require('../services/secrets');
const { logAdminAction } = require('../services/audit');

const INITIAL_PASSWORD_FILE = path.join(DATA_DIR, 'INITIAL_ADMIN_PASSWORD.txt');
const BCRYPT_COST = 12;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

class SQLiteSessionStore extends session.Store {
  get(sid, cb) {
    try {
      const db = getDb();
      const row = db
        .prepare(`SELECT sess, expired FROM sessions WHERE sid = ?`)
        .get(sid);
      if (!row) return cb(null, null);
      if (row.expired <= Date.now()) {
        db.prepare(`DELETE FROM sessions WHERE sid = ?`).run(sid);
        return cb(null, null);
      }
      return cb(null, JSON.parse(row.sess));
    } catch (err) {
      return cb(err);
    }
  }

  set(sid, sess, cb) {
    try {
      const db = getDb();
      const maxAge = sess?.cookie?.maxAge || SESSION_TTL_MS;
      const expired = Date.now() + maxAge;
      db.prepare(
        `INSERT OR REPLACE INTO sessions (sid, sess, expired) VALUES (?, ?, ?)`
      ).run(sid, JSON.stringify(sess), expired);
      return cb && cb(null);
    } catch (err) {
      return cb && cb(err);
    }
  }

  destroy(sid, cb) {
    try {
      const db = getDb();
      db.prepare(`DELETE FROM sessions WHERE sid = ?`).run(sid);
      return cb && cb(null);
    } catch (err) {
      return cb && cb(err);
    }
  }

  touch(sid, sess, cb) {
    return this.set(sid, sess, cb);
  }
}

function cleanupExpiredSessions() {
  try {
    const db = getDb();
    db.prepare(`DELETE FROM sessions WHERE expired <= ?`).run(Date.now());
  } catch (_) {
    // ignore
  }
}

function ensureAdminExists() {
  const db = getDb();
  const count = db.prepare(`SELECT COUNT(*) AS cnt FROM admins`).get().cnt;
  if (count > 0) return;

  ensureDataDir();
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(14);
  let initialPass = '';
  for (let i = 0; i < 14; i++) {
    initialPass += chars[bytes[i] % chars.length];
  }

  const hash = bcrypt.hashSync(initialPass, BCRYPT_COST);
  db.prepare(
    `INSERT INTO admins (password_hash, must_change_password, created_at) VALUES (?, 1, ?)`
  ).run(hash, Date.now());

  fs.writeFileSync(
    INITIAL_PASSWORD_FILE,
    `Initial Admin Password: ${initialPass}\nChange this password immediately in Bot Settings after logging in.\n`,
    { encoding: 'utf8', mode: 0o600 }
  );

  console.log('====================================================');
  console.log(`INITIAL ADMIN PASSWORD: ${initialPass}`);
  console.log(`Saved to: ${INITIAL_PASSWORD_FILE}`);
  console.log('====================================================');
}

function validatePasswordPolicy(password) {
  const p = String(password || '');
  if (p.length < 10) {
    return 'Password must be at least 10 characters long.';
  }
  if (!/[A-Za-z]/.test(p) || !/[0-9]/.test(p)) {
    return 'Password must contain both letters and numbers.';
  }
  return null;
}

// Per-IP rate limiting
const loginAttempts = new Map();

function getClientIp(req) {
  return req.ip || req.connection?.remoteAddress || 'unknown';
}

function checkRateLimit(ip) {
  const entry = loginAttempts.get(ip);
  if (!entry) return { locked: false };
  if (entry.lockedUntil && entry.lockedUntil > Date.now()) {
    const remainingSec = Math.ceil((entry.lockedUntil - Date.now()) / 1000);
    return { locked: true, remainingSec };
  }
  return { locked: false };
}

function recordFailedLogin(ip) {
  const entry = loginAttempts.get(ip) || { failures: 0, lockouts: 0, lockedUntil: 0 };
  entry.failures += 1;
  if (entry.failures >= 5) {
    entry.failures = 0;
    entry.lockouts += 1;
    const lockMinutes = Math.min(15 * Math.pow(2, entry.lockouts - 1), 24 * 60);
    entry.lockedUntil = Date.now() + lockMinutes * 60 * 1000;
    loginAttempts.set(ip, entry);
    return { justLocked: true, lockMinutes };
  }
  loginAttempts.set(ip, entry);
  return { justLocked: false };
}

function clearFailedLogins(ip) {
  loginAttempts.delete(ip);
}

function createSessionMiddleware() {
  return session({
    name: 'tgbot_admin_sid',
    store: new SQLiteSessionStore(),
    secret: getSessionSecret(),
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
      httpOnly: true,
      sameSite: 'strict',
      secure: 'auto',
      maxAge: SESSION_TTL_MS,
    },
  });
}

function requireAdminAuth(req, res, next) {
  if (!req.session || !req.session.adminId) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  const method = req.method.toUpperCase();
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    const origin = req.get('origin');
    const host = req.get('host');
    if (origin && host) {
      try {
        const originHost = new URL(origin).host;
        if (originHost !== host) {
          return res.status(403).json({ error: 'Cross-origin request rejected.' });
        }
      } catch (_) {
        return res.status(403).json({ error: 'Invalid origin header.' });
      }
    }
    const csrfHeader = req.get('x-csrf-token') || '';
    if (!req.session.csrfToken || csrfHeader !== req.session.csrfToken) {
      return res.status(403).json({ error: 'Invalid or missing CSRF token.' });
    }
  }
  return next();
}

function removeInitialPasswordFile() {
  try {
    if (fs.existsSync(INITIAL_PASSWORD_FILE)) {
      fs.unlinkSync(INITIAL_PASSWORD_FILE);
    }
  } catch (_) {
    // ignore
  }
}

function changeAdminPassword({ adminId, currentPassword, newPassword, currentSid, ip }) {
  const db = getDb();
  const admin = db.prepare(`SELECT * FROM admins WHERE id = ?`).get(adminId);
  if (!admin) throw new Error('Admin account not found.');

  if (!bcrypt.compareSync(String(currentPassword || ''), admin.password_hash)) {
    throw new Error('Current password is incorrect.');
  }

  const policyError = validatePasswordPolicy(newPassword);
  if (policyError) {
    throw new Error(policyError);
  }

  const hash = bcrypt.hashSync(String(newPassword), BCRYPT_COST);
  db.prepare(`UPDATE admins SET password_hash = ?, must_change_password = 0 WHERE id = ?`).run(
    hash,
    adminId
  );

  if (currentSid) {
    db.prepare(`DELETE FROM sessions WHERE sid <> ?`).run(currentSid);
  }

  removeInitialPasswordFile();

  logAdminAction({
    action: 'password_changed',
    category: 'logins',
    target: 'admin',
    details: { signed_out_other_sessions: true },
    ip,
  });
}

function resetPasswordCli(newPassword) {
  const policyError = validatePasswordPolicy(newPassword);
  if (policyError) {
    throw new Error(policyError);
  }
  const db = getDb();
  const hash = bcrypt.hashSync(String(newPassword), BCRYPT_COST);
  const admin = db.prepare(`SELECT id FROM admins LIMIT 1`).get();
  if (admin) {
    db.prepare(`UPDATE admins SET password_hash = ?, must_change_password = 0 WHERE id = ?`).run(
      hash,
      admin.id
    );
  } else {
    db.prepare(
      `INSERT INTO admins (password_hash, must_change_password, created_at) VALUES (?, 0, ?)`
    ).run(hash, Date.now());
  }
  db.prepare(`DELETE FROM sessions`).run();
  removeInitialPasswordFile();
}

module.exports = {
  BCRYPT_COST,
  SQLiteSessionStore,
  cleanupExpiredSessions,
  ensureAdminExists,
  validatePasswordPolicy,
  getClientIp,
  checkRateLimit,
  recordFailedLogin,
  clearFailedLogins,
  createSessionMiddleware,
  requireAdminAuth,
  changeAdminPassword,
  resetPasswordCli,
};
