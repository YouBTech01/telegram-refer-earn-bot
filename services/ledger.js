'use strict';

const { getDb, runImmediate } = require('../database/db');
const { coinsToUnits, formatCoins } = require('./money');
const { logAdminAction } = require('./audit');

function ensureWallet(userId, now = Date.now()) {
  const db = getDb();
  db.prepare(
    `INSERT OR IGNORE INTO wallets (
      user_id, balance_units, reserved_units, total_earned_units, total_commission_units, total_withdrawn_units, updated_at
    ) VALUES (?, 0, 0, 0, 0, 0, ?)`
  ).run(userId, now);
}

function getWallet(userId) {
  const db = getDb();
  ensureWallet(userId);
  return db.prepare(`SELECT * FROM wallets WHERE user_id = ?`).get(userId);
}

function getLedgerSum(userId) {
  const db = getDb();
  const row = db
    .prepare(`SELECT COALESCE(SUM(amount_units), 0) AS total FROM transactions WHERE user_id = ?`)
    .get(userId);
  return row ? Number(row.total) : 0;
}

function verifyLedgerConsistency(userId) {
  const wallet = getWallet(userId);
  const ledgerSum = getLedgerSum(userId);
  return {
    consistent: wallet.balance_units === ledgerSum,
    balance_units: wallet.balance_units,
    ledger_sum_units: ledgerSum,
  };
}

/**
 * Atomically apply a wallet balance change and append an immutable ledger row.
 * Must be called inside runImmediate or will start its own BEGIN IMMEDIATE transaction.
 */
function applyLedgerEntry({
  userId,
  type,
  amountUnits,
  reservedDeltaUnits = 0,
  earnedDeltaUnits = 0,
  commissionDeltaUnits = 0,
  withdrawnDeltaUnits = 0,
  refType = null,
  refId = null,
  sourceUserId = null,
  note = null,
}) {
  return runImmediate((db) => {
    const now = Date.now();
    ensureWallet(userId, now);
    const wallet = db.prepare(`SELECT * FROM wallets WHERE user_id = ?`).get(userId);

    const newBalance = wallet.balance_units + amountUnits;
    const newReserved = wallet.reserved_units + reservedDeltaUnits;

    if (newBalance < 0) {
      throw new Error('Insufficient coin balance.');
    }
    if (newReserved < 0) {
      throw new Error('Invalid reserved coin balance.');
    }

    db.prepare(
      `UPDATE wallets
       SET balance_units = ?,
           reserved_units = ?,
           total_earned_units = total_earned_units + ?,
           total_commission_units = total_commission_units + ?,
           total_withdrawn_units = total_withdrawn_units + ?,
           updated_at = ?
       WHERE user_id = ?`
    ).run(
      newBalance,
      newReserved,
      earnedDeltaUnits,
      commissionDeltaUnits,
      withdrawnDeltaUnits,
      now,
      userId
    );

    const result = db
      .prepare(
        `INSERT INTO transactions (
          user_id, type, amount_units, balance_after_units, ref_type, ref_id, source_user_id, note, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        userId,
        type,
        amountUnits,
        newBalance,
        refType,
        refId !== null && refId !== undefined ? String(refId) : null,
        sourceUserId,
        note,
        now
      );

    return {
      transactionId: result.lastInsertRowid,
      balance_units: newBalance,
      reserved_units: newReserved,
    };
  });
}

function adminAdjustBalance({ userId, action, coins, reason, ip = null }) {
  const cleanReason = String(reason || '').trim();
  if (!cleanReason) {
    throw new Error('Reason is required for coin adjustments.');
  }
  const numCoins = Number(coins);
  if (!Number.isFinite(numCoins) || numCoins < 0) {
    throw new Error('Coins must be a non-negative number.');
  }
  if (action !== 'set' && numCoins === 0) {
    throw new Error('Coins must be greater than 0.');
  }

  const targetUnits = coinsToUnits(numCoins);

  return runImmediate((db) => {
    const user = db.prepare(`SELECT id, username, first_name FROM users WHERE id = ?`).get(userId);
    if (!user) {
      throw new Error('User not found.');
    }
    ensureWallet(userId);
    const wallet = db.prepare(`SELECT * FROM wallets WHERE user_id = ?`).get(userId);

    let deltaUnits = 0;
    if (action === 'add') {
      deltaUnits = targetUnits;
    } else if (action === 'deduct') {
      deltaUnits = -targetUnits;
    } else if (action === 'set') {
      deltaUnits = targetUnits - wallet.balance_units;
      if (deltaUnits === 0) {
        throw new Error('Balance is already at that amount.');
      }
    } else {
      throw new Error('Invalid adjustment action.');
    }

    if (wallet.balance_units + deltaUnits < 0) {
      throw new Error('Cannot deduct more than the available balance.');
    }

    const type = deltaUnits > 0 ? 'admin_credit' : 'admin_debit';
    const earnedDelta = deltaUnits > 0 ? deltaUnits : 0;

    const res = applyLedgerEntry({
      userId,
      type,
      amountUnits: deltaUnits,
      earnedDeltaUnits: earnedDelta,
      refType: null,
      refId: null,
      note: cleanReason,
    });

    logAdminAction({
      action: type === 'admin_credit' ? 'wallet_credit' : 'wallet_debit',
      category: 'wallet',
      target: String(userId),
      details: {
        action,
        delta_coins: formatCoins(deltaUnits),
        new_balance_coins: formatCoins(res.balance_units),
        reason: cleanReason,
      },
      ip,
    });

    return {
      type,
      delta_units: deltaUnits,
      balance_units: res.balance_units,
      transactionId: res.transactionId,
    };
  });
}

function getUserTransactions(userId, { limit = 25, offset = 0 } = {}) {
  const db = getDb();
  const lim = Math.min(Math.max(Number(limit) || 25, 1), 200);
  const off = Math.max(Number(offset) || 0, 0);
  const rows = db
    .prepare(
      `SELECT t.*, su.username AS source_username, su.first_name AS source_first_name
       FROM transactions t
       LEFT JOIN users su ON su.id = t.source_user_id
       WHERE t.user_id = ?
       ORDER BY t.created_at DESC, t.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(userId, lim, off);
  const total = db
    .prepare(`SELECT COUNT(*) AS cnt FROM transactions WHERE user_id = ?`)
    .get(userId).cnt;
  return { rows, total };
}

module.exports = {
  ensureWallet,
  getWallet,
  getLedgerSum,
  verifyLedgerConsistency,
  applyLedgerEntry,
  adminAdjustBalance,
  getUserTransactions,
};
