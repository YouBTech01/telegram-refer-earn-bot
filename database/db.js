'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'bot.sqlite');
const SCHEMA_PATH = path.join(__dirname, 'schema.sql');

let dbInstance = null;

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const htaccessPath = path.join(DATA_DIR, '.htaccess');
  if (!fs.existsSync(htaccessPath)) {
    fs.writeFileSync(htaccessPath, 'Order deny,allow\nDeny from all\n', 'utf8');
  }
  const backupsDir = path.join(DATA_DIR, 'backups');
  if (!fs.existsSync(backupsDir)) {
    fs.mkdirSync(backupsDir, { recursive: true });
  }
}

function initDb(customPath) {
  if (dbInstance) {
    return dbInstance;
  }
  ensureDataDir();
  const targetPath = customPath || DB_PATH;
  const db = new Database(targetPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  const schemaSql = fs.readFileSync(SCHEMA_PATH, 'utf8');
  db.exec(schemaSql);

  dbInstance = db;
  return dbInstance;
}

function getDb() {
  if (!dbInstance) {
    return initDb();
  }
  return dbInstance;
}

function closeDb() {
  if (dbInstance) {
    try {
      dbInstance.pragma('wal_checkpoint(TRUNCATE)');
    } catch (_) {
      // ignore checkpoint errors on close
    }
    dbInstance.close();
    dbInstance = null;
  }
}

/**
 * Run a synchronous function inside a SQLite BEGIN IMMEDIATE transaction.
 * Supports nested calls cleanly using SAVEPOINT if already in a transaction.
 */
function runImmediate(fn) {
  const db = getDb();
  if (db.inTransaction) {
    return fn(db);
  }
  const txn = db.transaction(fn);
  return txn.immediate(db);
}

module.exports = {
  DATA_DIR,
  DB_PATH,
  ensureDataDir,
  initDb,
  getDb,
  closeDb,
  runImmediate,
};
