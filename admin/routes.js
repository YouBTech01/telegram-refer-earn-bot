'use strict';

const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const { getDb, runImmediate } = require('../database/db');
const {
  getClientIp,
  checkRateLimit,
  recordFailedLogin,
  clearFailedLogins,
  requireAdminAuth,
  changeAdminPassword,
} = require('./auth');
const {
  getSafeSettingsForClient,
  validateAndNormalizeSettings,
  saveSettings,
  getAllTexts,
  getDefaults,
  saveTexts,
  resetTextToDefault,
  getNumericSetting,
} = require('../services/settings');
const {
  verifyLedgerConsistency,
  adminAdjustBalance,
  getUserTransactions,
} = require('../services/ledger');
const {
  approveWithdrawal,
  markWithdrawalPaid,
  rejectWithdrawal,
  updateWithdrawalRef,
  getUserWithdrawals,
} = require('../services/withdrawals');
const {
  createBackup,
  listBackups,
  getBackupFilePath,
  restoreFromBuffer,
} = require('../services/backup');
const { logAdminAction, getAdminLogs } = require('../services/audit');
const { unitsToPaise, formatCoins, formatInr } = require('../services/money');
const { notifyUser } = require('../bot/handlers');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createAdminRouter(botManager) {
  const router = express.Router();

  // ── Auth Routes ────────────────────────────────────────────────────────────
  router.get('/auth/status', (req, res) => {
    const db = getDb();
    const authed = Boolean(req.session && req.session.adminId);
    const botStatus = botManager.getStatus();
    if (!authed) {
      return res.json({ authenticated: false, botStatus });
    }
    const admin = db.prepare(`SELECT must_change_password FROM admins WHERE id = ?`).get(req.session.adminId);
    const openPaymentsCount = db
      .prepare(`SELECT COUNT(*) AS cnt FROM withdrawals WHERE status IN ('pending', 'approved')`)
      .get().cnt;

    return res.json({
      authenticated: true,
      csrfToken: req.session.csrfToken,
      mustChangePassword: Boolean(admin?.must_change_password),
      botStatus,
      openPaymentsCount,
    });
  });

  router.post('/auth/login', async (req, res) => {
    const ip = getClientIp(req);
    const rl = checkRateLimit(ip);
    if (rl.locked) {
      return res.status(429).json({
        error: `Too many failed attempts. Try again in ${Math.ceil(rl.remainingSec / 60)} minute(s).`,
      });
    }

    const password = String(req.body?.password || '');
    const db = getDb();
    const admin = db.prepare(`SELECT * FROM admins LIMIT 1`).get();

    const valid = admin && bcrypt.compareSync(password, admin.password_hash);
    if (!valid) {
      const delay = 150 + crypto.randomInt(0, 300);
      await sleep(delay);
      const outcome = recordFailedLogin(ip);
      logAdminAction({
        action: outcome.justLocked ? 'login_lockout' : 'login_failed',
        category: 'logins',
        target: 'admin',
        details: outcome.justLocked ? { lock_minutes: outcome.lockMinutes } : null,
        ip,
      });
      if (outcome.justLocked) {
        return res.status(429).json({
          error: `Too many failed attempts. IP locked for ${outcome.lockMinutes} minutes.`,
        });
      }
      return res.status(401).json({ error: 'Invalid password.' });
    }

    clearFailedLogins(ip);

    req.session.regenerate((err) => {
      if (err) {
        return res.status(500).json({ error: 'Session creation failed.' });
      }
      req.session.adminId = admin.id;
      req.session.csrfToken = crypto.randomBytes(32).toString('hex');
      db.prepare(`UPDATE admins SET last_login_at = ? WHERE id = ?`).run(Date.now(), admin.id);

      logAdminAction({
        action: 'login_success',
        category: 'logins',
        target: 'admin',
        ip,
      });

      return res.json({
        ok: true,
        csrfToken: req.session.csrfToken,
        mustChangePassword: Boolean(admin.must_change_password),
      });
    });
  });

  // All routes below require authentication + CSRF
  router.use(requireAdminAuth);

  router.post('/auth/logout', (req, res) => {
    const ip = getClientIp(req);
    logAdminAction({ action: 'logout', category: 'logins', target: 'admin', ip });
    req.session.destroy(() => {
      res.clearCookie('tgbot_admin_sid');
      res.json({ ok: true });
    });
  });

  router.post('/auth/change-password', (req, res) => {
    try {
      changeAdminPassword({
        adminId: req.session.adminId,
        currentPassword: req.body?.current_password,
        newPassword: req.body?.new_password,
        currentSid: req.sessionID,
        ip: getClientIp(req),
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ── Dashboard ──────────────────────────────────────────────────────────────
  router.get('/dashboard', (req, res) => {
    const db = getDb();
    const now = Date.now();
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const todayMs = startOfToday.getTime();
    const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;
    const coinsPerRupee = getNumericSetting('coins_per_rupee', 100);

    const userStats = db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN is_verified = 1 THEN 1 ELSE 0 END), 0) AS verified,
           COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0) AS new_today,
           COALESCE(SUM(CASE WHEN last_active_at >= ? THEN 1 ELSE 0 END), 0) AS active_7d,
           COALESCE(SUM(CASE WHEN is_blocked = 1 THEN 1 ELSE 0 END), 0) AS blocked
         FROM users`
      )
      .get(todayMs, sevenDaysAgo);

    const refStats = db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS successful,
           COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending
         FROM referrals`
      )
      .get();

    const coinStats = db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN type = 'referral_reward' THEN amount_units ELSE 0 END), 0) AS rewards_units,
           COALESCE(SUM(CASE WHEN type = 'commission' THEN amount_units ELSE 0 END), 0) AS commission_units,
           COALESCE(SUM(CASE WHEN amount_units > 0 THEN amount_units ELSE 0 END), 0) AS total_distributed_units
         FROM transactions`
      )
      .get();

    const wStats = db
      .prepare(
        `SELECT
           COUNT(*) AS total_requests,
           COALESCE(SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END), 0) AS approved_count,
           COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
           COALESCE(SUM(CASE WHEN status IN ('pending', 'approved') THEN amount_paise ELSE 0 END), 0) AS open_paise,
           COALESCE(SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END), 0) AS paid_count,
           COALESCE(SUM(CASE WHEN status = 'paid' THEN amount_paise ELSE 0 END), 0) AS paid_paise
         FROM withdrawals`
      )
      .get();

    const walletTotals = db
      .prepare(`SELECT COALESCE(SUM(balance_units), 0) AS total_balance_units FROM wallets`)
      .get();

    const walletLiabilityPaise = unitsToPaise(walletTotals.total_balance_units, coinsPerRupee);
    const totalLiabilityPaise = Number(wStats.open_paise || 0) + walletLiabilityPaise;

    // 14-day chart
    const days = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - i);
      const start = d.getTime();
      const end = start + 24 * 60 * 60 * 1000;
      const newUsers = db
        .prepare(`SELECT COUNT(*) AS cnt FROM users WHERE created_at >= ? AND created_at < ?`)
        .get(start, end).cnt;
      const newRefs = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM referrals WHERE status = 'completed' AND completed_at >= ? AND completed_at < ?`
        )
        .get(start, end).cnt;
      days.push({
        date: d.toISOString().slice(0, 10),
        label: d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }),
        new_users: newUsers,
        referrals: newRefs,
      });
    }

    const awaitingPayments = db
      .prepare(
        `SELECT w.*, u.username, u.first_name
         FROM withdrawals w
         JOIN users u ON u.id = w.user_id
         WHERE w.status IN ('pending', 'approved')
         ORDER BY w.created_at ASC
         LIMIT 10`
      )
      .all();

    const newestUsers = db
      .prepare(
        `SELECT u.id, u.username, u.first_name, u.is_verified, u.is_blocked, u.created_at,
                COALESCE(w.balance_units, 0) AS balance_units
         FROM users u
         LEFT JOIN wallets w ON w.user_id = u.id
         ORDER BY u.created_at DESC
         LIMIT 10`
      )
      .all();

    res.json({
      botStatus: botManager.getStatus(),
      stats: {
        totalUsers: Number(userStats.total || 0),
        verifiedUsers: Number(userStats.verified || 0),
        newToday: Number(userStats.new_today || 0),
        active7d: Number(userStats.active_7d || 0),
        blockedUsers: Number(userStats.blocked || 0),
        successfulReferrals: Number(refStats.successful || 0),
        pendingReferrals: Number(refStats.pending || 0),
        totalDistributedUnits: Number(coinStats.total_distributed_units || 0),
        rewardDistributedUnits: Number(coinStats.rewards_units || 0),
        commissionDistributedUnits: Number(coinStats.commission_units || 0),
        totalWithdrawals: Number(wStats.total_requests || 0),
        approvedWithdrawals: Number(wStats.approved_count || 0),
        pendingWithdrawals: Number(wStats.pending_count || 0),
        openWithdrawalsPaise: Number(wStats.open_paise || 0),
        paidWithdrawalsCount: Number(wStats.paid_count || 0),
        paidWithdrawalsPaise: Number(wStats.paid_paise || 0),
        liabilityPaise: totalLiabilityPaise,
      },
      chart: days,
      awaitingPayments,
      newestUsers,
    });
  });

  // ── Users ──────────────────────────────────────────────────────────────────
  router.get('/users', (req, res) => {
    const db = getDb();
    const search = String(req.query.search || '').trim();
    const filter = String(req.query.filter || 'all');
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = 25;
    const offset = (page - 1) * limit;
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;

    const where = [];
    const params = [];

    if (search) {
      where.push(
        `(CAST(u.id AS TEXT) LIKE ? OR LOWER(COALESCE(u.username, '')) LIKE ? OR LOWER(COALESCE(u.first_name, '')) LIKE ? OR LOWER(u.ref_code) LIKE ?)`
      );
      const q = `%${search.toLowerCase()}%`;
      params.push(q, q, q, q);
    }

    if (filter === 'active7d') {
      where.push(`u.last_active_at >= ?`);
      params.push(sevenDaysAgo);
    } else if (filter === 'verified') {
      where.push(`u.is_verified = 1`);
    } else if (filter === 'unverified') {
      where.push(`u.is_verified = 0`);
    } else if (filter === 'blocked') {
      where.push(`u.is_blocked = 1`);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = db
      .prepare(`SELECT COUNT(*) AS cnt FROM users u ${whereSql}`)
      .get(...params).cnt;

    const rows = db
      .prepare(
        `SELECT u.*, COALESCE(w.balance_units, 0) AS balance_units,
                rb.username AS referrer_username, rb.first_name AS referrer_first_name,
                (SELECT COUNT(*) FROM referrals r WHERE r.referrer_id = u.id) AS referral_count
         FROM users u
         LEFT JOIN wallets w ON w.user_id = u.id
         LEFT JOIN users rb ON rb.id = u.referred_by
         ${whereSql}
         ORDER BY u.created_at DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset);

    res.json({ rows, total, page, totalPages: Math.max(Math.ceil(total / limit), 1) });
  });

  router.get('/users/:id', (req, res) => {
    const db = getDb();
    const userId = Number(req.params.id);
    const user = db
      .prepare(
        `SELECT u.*, rb.username AS referrer_username, rb.first_name AS referrer_first_name
         FROM users u
         LEFT JOIN users rb ON rb.id = u.referred_by
         WHERE u.id = ?`
      )
      .get(userId);
    if (!user) return res.status(404).json({ error: 'User not found.' });

    const coinsPerRupee = getNumericSetting('coins_per_rupee', 100);
    const ledgerCheck = verifyLedgerConsistency(userId);
    const wallet = db.prepare(`SELECT * FROM wallets WHERE user_id = ?`).get(userId);

    const refStats = db
      .prepare(
        `SELECT
           COUNT(*) AS direct,
           COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS successful,
           COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
           COALESCE(SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END), 0) AS rejected,
           COALESCE(SUM(CASE WHEN status = 'completed' THEN reward_units ELSE 0 END), 0) AS reward_units
         FROM referrals WHERE referrer_id = ?`
      )
      .get(userId);

    const txPage = Math.max(Number(req.query.txPage) || 1, 1);
    const txData = getUserTransactions(userId, { limit: 20, offset: (txPage - 1) * 20 });

    const referrals = db
      .prepare(
        `SELECT r.*, u.username AS referred_username, u.first_name AS referred_first_name
         FROM referrals r
         JOIN users u ON u.id = r.referred_id
         WHERE r.referrer_id = ?
         ORDER BY r.created_at DESC
         LIMIT 50`
      )
      .all(userId);

    const withdrawals = getUserWithdrawals(userId, 50);

    res.json({
      user,
      wallet,
      coinsPerRupee,
      ledgerCheck,
      refStats,
      transactions: txData,
      referrals,
      withdrawals,
    });
  });

  router.post('/users/:id/coins', (req, res) => {
    const userId = Number(req.params.id);
    try {
      const result = adminAdjustBalance({
        userId,
        action: req.body?.action,
        coins: req.body?.coins,
        reason: req.body?.reason,
        ip: getClientIp(req),
      });
      res.json({ ok: true, result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/users/:id/block', (req, res) => {
    const db = getDb();
    const userId = Number(req.params.id);
    const blocked = req.body?.blocked ? 1 : 0;
    const reason = String(req.body?.reason || '').trim() || null;

    const user = db.prepare(`SELECT id FROM users WHERE id = ?`).get(userId);
    if (!user) return res.status(404).json({ error: 'User not found.' });

    runImmediate(() => {
      db.prepare(`UPDATE users SET is_blocked = ?, block_reason = ? WHERE id = ?`).run(
        blocked,
        blocked ? reason : null,
        userId
      );
      logAdminAction({
        action: blocked ? 'user_blocked' : 'user_unblocked',
        category: 'users',
        target: String(userId),
        details: reason ? { reason } : null,
        ip: getClientIp(req),
      });
    });

    res.json({ ok: true });
  });

  // ── Referrals ──────────────────────────────────────────────────────────────
  router.get('/referrals/overview', (req, res) => {
    const db = getDb();
    const totals = db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS completed,
           COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
           COALESCE(SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END), 0) AS rejected,
           COALESCE(SUM(CASE WHEN status = 'completed' THEN reward_units ELSE 0 END), 0) AS reward_units,
           COALESCE(SUM(CASE WHEN status = 'completed' THEN commission_units ELSE 0 END), 0) AS commission_units
         FROM referrals`
      )
      .get();

    const topReferrers = db
      .prepare(
        `SELECT u.id, u.username, u.first_name,
                COUNT(r.id) AS total_refs,
                COALESCE(SUM(CASE WHEN r.status = 'completed' THEN 1 ELSE 0 END), 0) AS successful_refs,
                COALESCE(SUM(r.reward_units), 0) AS reward_units,
                COALESCE(w.total_commission_units, 0) AS commission_units
         FROM users u
         JOIN referrals r ON r.referrer_id = u.id
         LEFT JOIN wallets w ON w.user_id = u.id
         GROUP BY u.id
         ORDER BY successful_refs DESC, total_refs DESC
         LIMIT 10`
      )
      .all();

    res.json({
      totals,
      topReferrers,
      rates: {
        referral_reward: getNumericSetting('referral_reward', 25),
        commission_percent: getNumericSetting('commission_percent', 10),
      },
    });
  });

  router.get('/referrals/relationships', (req, res) => {
    const db = getDb();
    const status = String(req.query.status || 'all');
    const search = String(req.query.search || '').trim().toLowerCase();
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = 25;
    const offset = (page - 1) * limit;

    const where = [];
    const params = [];
    if (status !== 'all') {
      where.push(`r.status = ?`);
      params.push(status);
    }
    if (search) {
      where.push(
        `(CAST(r.referrer_id AS TEXT) LIKE ? OR CAST(r.referred_id AS TEXT) LIKE ? OR LOWER(COALESCE(ref.username, '')) LIKE ? OR LOWER(COALESCE(red.username, '')) LIKE ?)`
      );
      const q = `%${search}%`;
      params.push(q, q, q, q);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const total = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM referrals r
         JOIN users ref ON ref.id = r.referrer_id
         JOIN users red ON red.id = r.referred_id
         ${whereSql}`
      )
      .get(...params).cnt;

    const rows = db
      .prepare(
        `SELECT r.*,
                ref.username AS referrer_username, ref.first_name AS referrer_first_name,
                red.username AS referred_username, red.first_name AS referred_first_name,
                up.username AS upline_username, up.first_name AS upline_first_name
         FROM referrals r
         JOIN users ref ON ref.id = r.referrer_id
         JOIN users red ON red.id = r.referred_id
         LEFT JOIN users up ON up.id = r.upline_id
         ${whereSql}
         ORDER BY r.created_at DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset);

    res.json({ rows, total, page, totalPages: Math.max(Math.ceil(total / limit), 1) });
  });

  router.get('/referrals/tree/:userId', (req, res) => {
    const db = getDb();
    const rootId = Number(req.params.userId);
    const root = db
      .prepare(`SELECT id, username, first_name, referred_by, is_verified, is_blocked FROM users WHERE id = ?`)
      .get(rootId);
    if (!root) return res.status(404).json({ error: 'User not found.' });

    // Upline chain
    const upline = [];
    let currId = root.referred_by;
    const seen = new Set([rootId]);
    while (currId && !seen.has(currId) && upline.length < 10) {
      seen.add(currId);
      const u = db
        .prepare(`SELECT id, username, first_name, referred_by, is_verified, is_blocked FROM users WHERE id = ?`)
        .get(currId);
      if (!u) break;
      upline.unshift(u);
      currId = u.referred_by;
    }

    function getChildren(parentId, depth) {
      if (depth > 3) return [];
      const rows = db
        .prepare(
          `SELECT u.id, u.username, u.first_name, u.is_verified, u.is_blocked, r.status, r.reward_units
           FROM referrals r
           JOIN users u ON u.id = r.referred_id
           WHERE r.referrer_id = ?
           ORDER BY r.created_at DESC
           LIMIT 50`
        )
        .all(parentId);
      return rows.map((row) => ({
        ...row,
        children: depth < 3 ? getChildren(row.id, depth + 1) : [],
      }));
    }

    res.json({
      root,
      upline,
      downline: getChildren(rootId, 1),
    });
  });

  router.get('/referrals/ledger', (req, res) => {
    const db = getDb();
    const type = req.query.type === 'commission' ? 'commission' : 'referral_reward';
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = 25;
    const offset = (page - 1) * limit;

    const total = db
      .prepare(`SELECT COUNT(*) AS cnt FROM transactions WHERE type = ?`)
      .get(type).cnt;

    const rows = db
      .prepare(
        `SELECT t.*,
                u.username AS user_username, u.first_name AS user_first_name,
                su.username AS source_username, su.first_name AS source_first_name
         FROM transactions t
         JOIN users u ON u.id = t.user_id
         LEFT JOIN users su ON su.id = t.source_user_id
         WHERE t.type = ?
         ORDER BY t.created_at DESC, t.id DESC
         LIMIT ? OFFSET ?`
      )
      .all(type, limit, offset);

    res.json({ rows, total, page, totalPages: Math.max(Math.ceil(total / limit), 1) });
  });

  router.get('/referrals/suspicious', (req, res) => {
    const db = getDb();
    const thresholdHour = getNumericSetting('suspicious_burst_per_hour', 15);
    const threshold24h = thresholdHour * 4;
    const now = Date.now();
    const oneHourAgo = now - 60 * 60 * 1000;
    const dayAgo = now - 24 * 60 * 60 * 1000;
    const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;

    const flagged = new Map();
    const addFlag = (user, reason) => {
      if (!flagged.has(user.id)) {
        flagged.set(user.id, {
          user_id: user.id,
          username: user.username,
          first_name: user.first_name,
          is_blocked: user.is_blocked,
          reasons: [],
        });
      }
      flagged.get(user.id).reasons.push(reason);
    };

    // 1. Burst per hour & 2. Burst per 24h
    const bursts = db
      .prepare(
        `SELECT u.id, u.username, u.first_name, u.is_blocked,
                COALESCE(SUM(CASE WHEN r.created_at >= ? THEN 1 ELSE 0 END), 0) AS last_1h,
                COALESCE(SUM(CASE WHEN r.created_at >= ? THEN 1 ELSE 0 END), 0) AS last_24h
         FROM users u
         JOIN referrals r ON r.referrer_id = u.id
         WHERE r.created_at >= ?
         GROUP BY u.id`
      )
      .all(oneHourAgo, dayAgo, dayAgo);

    for (const row of bursts) {
      if (row.last_1h > thresholdHour) {
        addFlag(row, `${row.last_1h} referrals in last 1h (threshold ${thresholdHour})`);
      }
      if (row.last_24h > threshold24h) {
        addFlag(row, `${row.last_24h} referrals in last 24h (threshold ${threshold24h})`);
      }
    }

    // 3. >=70% never joined, 4. >=80% no username, 5. >=3 blocked referred accounts
    const quality = db
      .prepare(
        `SELECT u.id, u.username, u.first_name, u.is_blocked,
                COUNT(r.id) AS total_refs,
                COALESCE(SUM(CASE WHEN red.is_verified = 0 THEN 1 ELSE 0 END), 0) AS unverified_refs,
                COALESCE(SUM(CASE WHEN red.username IS NULL OR red.username = '' THEN 1 ELSE 0 END), 0) AS no_username_refs,
                COALESCE(SUM(CASE WHEN red.is_blocked = 1 THEN 1 ELSE 0 END), 0) AS blocked_refs
         FROM users u
         JOIN referrals r ON r.referrer_id = u.id
         JOIN users red ON red.id = r.referred_id
         GROUP BY u.id`
      )
      .all();

    for (const row of quality) {
      if (row.total_refs >= 10 && row.unverified_refs / row.total_refs >= 0.7) {
        const pct = Math.round((row.unverified_refs / row.total_refs) * 100);
        addFlag(row, `${pct}% of ${row.total_refs} referrals never joined channel`);
      }
      if (row.total_refs >= 10 && row.no_username_refs / row.total_refs >= 0.8) {
        const pct = Math.round((row.no_username_refs / row.total_refs) * 100);
        addFlag(row, `${pct}% of ${row.total_refs} referred accounts have no username`);
      }
      if (row.blocked_refs >= 3) {
        addFlag(row, `${row.blocked_refs} referred accounts are blocked`);
      }
    }

    // 6. 5+ signups < 10s apart in last 7 days
    const recentRefs = db
      .prepare(
        `SELECT r.referrer_id, r.created_at, u.username, u.first_name, u.is_blocked
         FROM referrals r
         JOIN users u ON u.id = r.referrer_id
         WHERE r.created_at >= ?
         ORDER BY r.referrer_id, r.created_at ASC`
      )
      .all(sevenDaysAgo);

    let prevRefId = null;
    let prevTime = 0;
    let rapidCount = 0;
    let rapidUser = null;
    const flushRapid = () => {
      if (rapidUser && rapidCount >= 5) {
        addFlag(rapidUser, `${rapidCount} sign-ups less than 10s apart (last 7 days)`);
      }
    };
    for (const row of recentRefs) {
      if (row.referrer_id !== prevRefId) {
        flushRapid();
        prevRefId = row.referrer_id;
        prevTime = row.created_at;
        rapidCount = 0;
        rapidUser = {
          id: row.referrer_id,
          username: row.username,
          first_name: row.first_name,
          is_blocked: row.is_blocked,
        };
      } else {
        if (row.created_at - prevTime < 10000) {
          rapidCount++;
        }
        prevTime = row.created_at;
      }
    }
    flushRapid();

    res.json({ rows: Array.from(flagged.values()) });
  });

  // ── Payments ───────────────────────────────────────────────────────────────
  router.get('/payments', (req, res) => {
    const db = getDb();
    const tab = String(req.query.tab || 'open');
    const search = String(req.query.search || '').trim().toLowerCase();
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = 25;
    const offset = (page - 1) * limit;

    const countsRows = db
      .prepare(`SELECT status, COUNT(*) AS cnt FROM withdrawals GROUP BY status`)
      .all();
    const counts = {
      open: 0,
      pending: 0,
      approved: 0,
      paid: 0,
      rejected: 0,
      cancelled: 0,
      all: 0,
    };
    for (const r of countsRows) {
      counts[r.status] = r.cnt;
      counts.all += r.cnt;
      if (r.status === 'pending' || r.status === 'approved') {
        counts.open += r.cnt;
      }
    }

    const where = [];
    const params = [];
    if (tab === 'open') {
      where.push(`w.status IN ('pending', 'approved')`);
    } else if (tab !== 'all') {
      where.push(`w.status = ?`);
      params.push(tab);
    }

    if (search) {
      const cleanId = search.replace(/^#/, '');
      where.push(
        `(CAST(w.id AS TEXT) = ? OR CAST(w.user_id AS TEXT) LIKE ? OR LOWER(COALESCE(u.username, '')) LIKE ? OR LOWER(w.upi_id) LIKE ? OR LOWER(COALESCE(w.payment_ref, '')) LIKE ?)`
      );
      const q = `%${search}%`;
      params.push(cleanId, q, q, q, q);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM withdrawals w JOIN users u ON u.id = w.user_id ${whereSql}`
      )
      .get(...params).cnt;

    const rows = db
      .prepare(
        `SELECT w.*, u.username, u.first_name
         FROM withdrawals w
         JOIN users u ON u.id = w.user_id
         ${whereSql}
         ORDER BY w.created_at DESC, w.id DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset);

    res.json({ rows, counts, total, page, totalPages: Math.max(Math.ceil(total / limit), 1) });
  });

  router.post('/payments/:id/approve', async (req, res) => {
    try {
      const w = approveWithdrawal({
        withdrawalId: Number(req.params.id),
        note: req.body?.note || '',
        ip: getClientIp(req),
      });
      await notifyUser(
        botManager.bot?.telegram,
        w.user_id,
        `✅ <b>Withdrawal #${w.id} Approved</b>\n\nYour request for <b>${formatInr(w.amount_paise)}</b> has been approved and is awaiting payment.`
      );
      res.json({ ok: true, withdrawal: w });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/payments/:id/paid', async (req, res) => {
    try {
      const w = markWithdrawalPaid({
        withdrawalId: Number(req.params.id),
        paymentRef: req.body?.payment_ref || '',
        note: req.body?.note || '',
        ip: getClientIp(req),
      });
      const refLine = w.payment_ref ? `\nTransaction Ref: <code>${w.payment_ref}</code>` : '';
      await notifyUser(
        botManager.bot?.telegram,
        w.user_id,
        `💸 <b>Withdrawal #${w.id} Paid!</b>\n\n<b>${formatInr(w.amount_paise)}</b> (${formatCoins(w.coins_units)} 🪙) has been sent to your UPI ID.${refLine}`
      );
      res.json({ ok: true, withdrawal: w });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/payments/:id/reject', async (req, res) => {
    try {
      const w = rejectWithdrawal({
        withdrawalId: Number(req.params.id),
        reason: req.body?.reason || '',
        ip: getClientIp(req),
      });
      await notifyUser(
        botManager.bot?.telegram,
        w.user_id,
        `❌ <b>Withdrawal #${w.id} Rejected</b>\n\n<b>${formatCoins(w.coins_units)} 🪙</b> has been refunded to your wallet.\nReason: ${w.admin_note}`
      );
      res.json({ ok: true, withdrawal: w });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/payments/:id/reference', (req, res) => {
    try {
      const w = updateWithdrawalRef({
        withdrawalId: Number(req.params.id),
        paymentRef: req.body?.payment_ref,
        note: req.body?.note,
        ip: getClientIp(req),
      });
      res.json({ ok: true, withdrawal: w });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ── Settings ───────────────────────────────────────────────────────────────
  router.get('/settings', (req, res) => {
    res.json({
      settings: getSafeSettingsForClient(),
      botStatus: botManager.getStatus(),
    });
  });

  router.post('/settings', async (req, res) => {
    try {
      const current = getSafeSettingsForClient();
      const updates = validateAndNormalizeSettings(req.body || {});
      const needsReconnect =
        req.body?.restart === true ||
        updates.bot_token !== undefined ||
        (updates.bot_mode !== undefined && updates.bot_mode !== current.bot_mode) ||
        (updates.webhook_url !== undefined && updates.webhook_url !== current.webhook_url);

      if (Object.keys(updates).length > 0) {
        saveSettings(updates);
        const loggedUpdates = { ...updates };
        if (loggedUpdates.bot_token) loggedUpdates.bot_token = '[REDACTED]';
        logAdminAction({
          action: 'settings_updated',
          category: 'settings',
          target: 'bot_settings',
          details: loggedUpdates,
          ip: getClientIp(req),
        });
      }

      let testResult = null;
      if (needsReconnect) {
        await botManager.restart();
        testResult = await botManager.testConnection();
        logAdminAction({
          action: 'bot_restarted',
          category: 'settings',
          target: 'bot',
          details: { status: botManager.getStatus().status },
          ip: getClientIp(req),
        });
      }

      res.json({
        ok: true,
        settings: getSafeSettingsForClient(),
        botStatus: botManager.getStatus(),
        testResult,
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/settings/test', async (req, res) => {
    try {
      const tokenOverride = String(req.body?.bot_token || '').trim();
      let channelOverride = '';
      if (req.body?.channel_link || req.body?.channel_id) {
        const norm = validateAndNormalizeSettings({
          channel_link: req.body.channel_link,
          channel_id: req.body.channel_id,
        });
        channelOverride = norm.channel_username || '';
      }
      const result = await botManager.testConnection({ tokenOverride, channelOverride });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/settings/reconnect', async (req, res) => {
    await botManager.restart();
    logAdminAction({
      action: 'bot_restarted',
      category: 'settings',
      target: 'bot',
      details: { status: botManager.getStatus().status },
      ip: getClientIp(req),
    });
    res.json({ ok: true, botStatus: botManager.getStatus() });
  });

  // ── Help & Bot Content ─────────────────────────────────────────────────────
  router.get('/content', (req, res) => {
    res.json({
      texts: getAllTexts(),
      defaults: getDefaults().texts,
    });
  });

  router.post('/content', (req, res) => {
    try {
      const texts = saveTexts(req.body || {});
      logAdminAction({
        action: 'content_updated',
        category: 'content',
        target: 'bot_texts',
        details: { keys: Object.keys(req.body || {}) },
        ip: getClientIp(req),
      });
      res.json({ ok: true, texts });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/content/reset', (req, res) => {
    try {
      const key = String(req.body?.key || '');
      const value = resetTextToDefault(key);
      logAdminAction({
        action: 'content_reset',
        category: 'content',
        target: key,
        ip: getClientIp(req),
      });
      res.json({ ok: true, key, value });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ── Backup & Restore ───────────────────────────────────────────────────────
  router.get('/backups', (req, res) => {
    res.json({ backups: listBackups() });
  });

  router.post('/backups', async (req, res) => {
    try {
      const info = await createBackup({ prefix: 'manual', log: true, ip: getClientIp(req) });
      res.json({ ok: true, backup: info });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/backups/:filename', (req, res) => {
    try {
      const filePath = getBackupFilePath(req.params.filename);
      logAdminAction({
        action: 'backup_downloaded',
        category: 'backups',
        target: req.params.filename,
        ip: getClientIp(req),
      });
      res.download(filePath, req.params.filename);
    } catch (err) {
      res.status(404).json({ error: err.message });
    }
  });

  router.post(
    '/backups/restore',
    express.raw({ type: 'application/octet-stream', limit: '100mb' }),
    async (req, res) => {
      try {
        let buffer = null;
        if (Buffer.isBuffer(req.body)) {
          buffer = req.body;
        } else if (req.body && typeof req.body.data === 'string') {
          buffer = Buffer.from(req.body.data, 'base64');
        }
        if (!buffer || buffer.length === 0) {
          return res.status(400).json({ error: 'No backup file provided.' });
        }
        await restoreFromBuffer(buffer, { botManager, ip: getClientIp(req) });
        res.json({ ok: true, botStatus: botManager.getStatus() });
      } catch (err) {
        res.status(400).json({ error: err.message });
      }
    }
  );

  // ── Activity Logs ──────────────────────────────────────────────────────────
  router.get('/logs', (req, res) => {
    const category = String(req.query.category || 'all');
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = 50;
    const data = getAdminLogs({ category, limit, offset: (page - 1) * limit });
    res.json({
      rows: data.rows,
      total: data.total,
      page,
      totalPages: Math.max(Math.ceil(data.total / limit), 1),
    });
  });

  return router;
}

module.exports = { createAdminRouter };
