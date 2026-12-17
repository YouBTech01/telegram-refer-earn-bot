'use strict';

const { getDb } = require('../database/db');

function logAdminAction({ action, category, target = null, details = null, ip = null }) {
  const db = getDb();
  const detailStr =
    details === null || details === undefined
      ? null
      : typeof details === 'string'
        ? details
        : JSON.stringify(details);

  db.prepare(
    `INSERT INTO admin_logs (action, category, target, details, ip, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(action, category, target ? String(target) : null, detailStr, ip, Date.now());
}

function getAdminLogs({ category = 'all', limit = 50, offset = 0 } = {}) {
  const db = getDb();
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const off = Math.max(Number(offset) || 0, 0);

  if (category && category !== 'all') {
    const rows = db
      .prepare(
        `SELECT * FROM admin_logs WHERE category = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
      )
      .all(category, lim, off);
    const total = db
      .prepare(`SELECT COUNT(*) AS cnt FROM admin_logs WHERE category = ?`)
      .get(category).cnt;
    return { rows, total };
  }

  const rows = db
    .prepare(`SELECT * FROM admin_logs ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(lim, off);
  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM admin_logs`).get().cnt;
  return { rows, total };
}

module.exports = {
  logAdminAction,
  getAdminLogs,
};
