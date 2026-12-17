'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { DATA_DIR, DB_PATH, getDb, initDb, closeDb, ensureDataDir } = require('../database/db');
const { invalidateSettingsCache } = require('./settings');
const { logAdminAction } = require('./audit');

const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
const REQUIRED_TABLES = [
  'users',
  'referrals',
  'wallets',
  'transactions',
  'withdrawals',
  'bot_settings',
  'admins',
  'admin_logs',
  'sessions',
];

function formatTimestamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  );
}

async function createBackup({ prefix = 'manual', log = true, ip = null } = {}) {
  ensureDataDir();
  const db = getDb();
  const filename = `${prefix}-${formatTimestamp()}.sqlite`;
  const destPath = path.join(BACKUPS_DIR, filename);

  await db.backup(destPath);
  const stat = fs.statSync(destPath);

  if (log) {
    logAdminAction({
      action: 'backup_created',
      category: 'backups',
      target: filename,
      details: { size_bytes: stat.size, prefix },
      ip,
    });
  }

  return {
    filename,
    size: stat.size,
    created_at: stat.mtimeMs,
  };
}

function listBackups() {
  ensureDataDir();
  const files = fs.readdirSync(BACKUPS_DIR).filter((f) => f.endsWith('.sqlite'));
  return files
    .map((filename) => {
      const fullPath = path.join(BACKUPS_DIR, filename);
      const stat = fs.statSync(fullPath);
      return {
        filename,
        size: stat.size,
        created_at: stat.mtimeMs,
        type: filename.startsWith('auto-')
          ? 'auto'
          : filename.includes('prerestore')
            ? 'prerestore'
            : 'manual',
      };
    })
    .sort((a, b) => b.created_at - a.created_at);
}

function getBackupFilePath(filename) {
  if (!filename || !/^[A-Za-z0-9_.-]+\.sqlite$/.test(filename)) {
    throw new Error('Invalid backup filename.');
  }
  const fullPath = path.join(BACKUPS_DIR, filename);
  if (!fs.existsSync(fullPath)) {
    throw new Error('Backup file not found.');
  }
  return fullPath;
}

async function runAutoBackupIfNeeded() {
  ensureDataDir();
  const autos = listBackups().filter((b) => b.filename.startsWith('auto-'));
  const latest = autos[0];
  const dayMs = 24 * 60 * 60 * 1000;
  if (!latest || Date.now() - latest.created_at >= dayMs) {
    await createBackup({ prefix: 'auto', log: false });
    const updatedAutos = listBackups().filter((b) => b.filename.startsWith('auto-'));
    for (const old of updatedAutos.slice(14)) {
      try {
        fs.unlinkSync(path.join(BACKUPS_DIR, old.filename));
      } catch (_) {
        // ignore
      }
    }
  }
}

function validateSqliteBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 100) {
    throw new Error('Uploaded file is empty or too small to be a SQLite database.');
  }
  const header = buffer.slice(0, 16).toString('utf8');
  if (header !== 'SQLite format 3\0') {
    throw new Error('Invalid SQLite file header.');
  }

  ensureDataDir();
  const tmpPath = path.join(BACKUPS_DIR, `.validate-${Date.now()}.tmp`);
  fs.writeFileSync(tmpPath, buffer);

  let testDb = null;
  try {
    testDb = new Database(tmpPath, { readonly: true });
    const integrity = testDb.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') {
      throw new Error(`Database integrity check failed: ${integrity}`);
    }
    const tables = testDb
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all()
      .map((r) => r.name);
    for (const req of REQUIRED_TABLES) {
      if (!tables.includes(req)) {
        throw new Error(`Missing required table: ${req}`);
      }
    }
  } finally {
    if (testDb) {
      try {
        testDb.close();
      } catch (_) {
        // ignore
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch (_) {
      // ignore
    }
  }
}

async function restoreFromBuffer(buffer, { botManager = null, ip = null } = {}) {
  validateSqliteBuffer(buffer);

  // Create safety backup first
  await createBackup({ prefix: 'manual-prerestore', log: false });

  if (botManager) {
    await botManager.stop();
  }

  closeDb();

  // Remove stale WAL/SHM files before replacing DB_PATH
  for (const suffix of ['', '-wal', '-shm']) {
    const p = DB_PATH + suffix;
    if (fs.existsSync(p) && suffix !== '') {
      fs.unlinkSync(p);
    }
  }
  fs.writeFileSync(DB_PATH, buffer);

  initDb();
  invalidateSettingsCache();

  logAdminAction({
    action: 'backup_restored',
    category: 'backups',
    target: 'bot.sqlite',
    details: { size_bytes: buffer.length },
    ip,
  });

  if (botManager) {
    await botManager.startIfConfigured();
  }
}

module.exports = {
  BACKUPS_DIR,
  createBackup,
  listBackups,
  getBackupFilePath,
  runAutoBackupIfNeeded,
  validateSqliteBuffer,
  restoreFromBuffer,
};
