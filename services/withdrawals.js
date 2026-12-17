'use strict';

const { getDb, runImmediate } = require('../database/db');
const { getNumericSetting } = require('./settings');
const { rupeesToUnits, formatInr, formatCoins } = require('./money');
const { applyLedgerEntry, ensureWallet } = require('./ledger');
const { logAdminAction } = require('./audit');

function validateUpiId(raw) {
  const upi = String(raw || '').trim().toLowerCase();
  if (upi.length < 5 || upi.length > 100) {
    return { valid: false, error: 'UPI ID must be between 5 and 100 characters.' };
  }
  if (!/^[a-z0-9._-]+@[a-z0-9.-]+$/.test(upi) || upi.split('@').length !== 2) {
    return { valid: false, error: 'Invalid UPI ID format. Example: name@bank' };
  }
  const [local, domain] = upi.split('@');
  if (local.length < 2 || domain.length < 2) {
    return { valid: false, error: 'Invalid UPI ID format. Example: name@bank' };
  }
  return { valid: true, upi };
}

function maskUpiId(upi) {
  if (!upi || typeof upi !== 'string') return 'Not set';
  const parts = upi.split('@');
  if (parts.length !== 2) return upi;
  const [local, bank] = parts;
  if (local.length <= 2) {
    return `${local[0]}••@${bank}`;
  }
  if (local.length <= 4) {
    return `${local.slice(0, 1)}••${local.slice(-1)}@${bank}`;
  }
  return `${local.slice(0, 2)}••${local.slice(-1)}@${bank}`;
}

function createWithdrawalRequest({ userId, amountRupees }) {
  const rupees = Number(amountRupees);
  if (!Number.isInteger(rupees) || rupees <= 0) {
    throw new Error('Withdrawal amount must be a whole number of rupees.');
  }

  const minW = getNumericSetting('min_withdrawal', 25);
  const maxW = getNumericSetting('max_withdrawal', 1000);
  const coinsPerRupee = getNumericSetting('coins_per_rupee', 100);

  if (rupees < minW) {
    throw new Error(`Minimum withdrawal is ₹${minW}.`);
  }
  if (rupees > maxW) {
    throw new Error(`Maximum withdrawal is ₹${maxW} per request.`);
  }

  const amountPaise = rupees * 100;
  const coinsUnits = rupeesToUnits(rupees, coinsPerRupee);

  return runImmediate((db) => {
    const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
    if (!user) {
      throw new Error('User not found.');
    }
    if (user.is_blocked) {
      throw new Error('Your account is blocked.');
    }
    if (!user.upi_id) {
      throw new Error('Please set your UPI ID first.');
    }

    ensureWallet(userId);
    const wallet = db.prepare(`SELECT * FROM wallets WHERE user_id = ?`).get(userId);
    if (wallet.balance_units < coinsUnits) {
      throw new Error('Insufficient coin balance.');
    }

    const now = Date.now();
    const res = db
      .prepare(
        `INSERT INTO withdrawals (
          user_id, coins_units, amount_paise, coins_per_rupee, upi_id, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`
      )
      .run(userId, coinsUnits, amountPaise, coinsPerRupee, user.upi_id, now, now);

    const withdrawalId = res.lastInsertRowid;

    applyLedgerEntry({
      userId,
      type: 'withdrawal_reserve',
      amountUnits: -coinsUnits,
      reservedDeltaUnits: coinsUnits,
      refType: 'withdrawal',
      refId: String(withdrawalId),
      note: `Withdrawal request #${withdrawalId} (${formatInr(amountPaise)})`,
    });

    return db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
  });
}

function cancelWithdrawalByUser({ userId, withdrawalId }) {
  return runImmediate((db) => {
    const w = db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
    if (!w || w.user_id !== userId) {
      throw new Error('Withdrawal request not found.');
    }
    if (w.status !== 'pending') {
      throw new Error('Only pending withdrawal requests can be cancelled.');
    }

    const now = Date.now();
    db.prepare(
      `UPDATE withdrawals SET status = 'cancelled', updated_at = ?, processed_at = ? WHERE id = ?`
    ).run(now, now, withdrawalId);

    applyLedgerEntry({
      userId,
      type: 'withdrawal_refund',
      amountUnits: w.coins_units,
      reservedDeltaUnits: -w.coins_units,
      refType: 'withdrawal',
      refId: String(withdrawalId),
      note: `Cancelled by user (#${withdrawalId})`,
    });

    return db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
  });
}

function approveWithdrawal({ withdrawalId, note = '', ip = null }) {
  return runImmediate((db) => {
    const w = db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
    if (!w) throw new Error('Withdrawal request not found.');
    if (w.status !== 'pending') {
      throw new Error(`Cannot approve a withdrawal with status "${w.status}".`);
    }

    const now = Date.now();
    const cleanNote = String(note || '').trim() || null;
    db.prepare(
      `UPDATE withdrawals SET status = 'approved', admin_note = COALESCE(?, admin_note), updated_at = ? WHERE id = ?`
    ).run(cleanNote, now, withdrawalId);

    logAdminAction({
      action: 'withdrawal_approved',
      category: 'payments',
      target: `#${withdrawalId}`,
      details: {
        user_id: w.user_id,
        amount_inr: formatInr(w.amount_paise),
        coins: formatCoins(w.coins_units),
        note: cleanNote,
      },
      ip,
    });

    return db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
  });
}

function markWithdrawalPaid({ withdrawalId, paymentRef = '', note = '', ip = null }) {
  return runImmediate((db) => {
    const w = db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
    if (!w) throw new Error('Withdrawal request not found.');
    if (w.status !== 'pending' && w.status !== 'approved') {
      throw new Error(`Cannot mark paid a withdrawal with status "${w.status}".`);
    }

    const now = Date.now();
    const cleanRef = String(paymentRef || '').trim() || null;
    const cleanNote = String(note || '').trim() || null;

    db.prepare(
      `UPDATE withdrawals
       SET status = 'paid',
           payment_ref = ?,
           admin_note = COALESCE(?, admin_note),
           updated_at = ?,
           processed_at = ?
       WHERE id = ?`
    ).run(cleanRef, cleanNote, now, now, withdrawalId);

    ensureWallet(w.user_id, now);
    const wallet = db.prepare(`SELECT * FROM wallets WHERE user_id = ?`).get(w.user_id);
    if (wallet.reserved_units < w.coins_units) {
      throw new Error('Reserved coin balance mismatch.');
    }

    db.prepare(
      `UPDATE wallets
       SET reserved_units = reserved_units - ?,
           total_withdrawn_units = total_withdrawn_units + ?,
           updated_at = ?
       WHERE user_id = ?`
    ).run(w.coins_units, w.coins_units, now, w.user_id);

    logAdminAction({
      action: 'withdrawal_paid',
      category: 'payments',
      target: `#${withdrawalId}`,
      details: {
        user_id: w.user_id,
        amount_inr: formatInr(w.amount_paise),
        coins: formatCoins(w.coins_units),
        payment_ref: cleanRef,
        note: cleanNote,
      },
      ip,
    });

    return db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
  });
}

function rejectWithdrawal({ withdrawalId, reason, ip = null }) {
  const cleanReason = String(reason || '').trim();
  if (!cleanReason) {
    throw new Error('Rejection reason is required.');
  }

  return runImmediate((db) => {
    const w = db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
    if (!w) throw new Error('Withdrawal request not found.');
    if (w.status === 'paid') {
      throw new Error('A paid withdrawal cannot be rejected.');
    }
    if (w.status !== 'pending' && w.status !== 'approved') {
      throw new Error(`Cannot reject a withdrawal with status "${w.status}".`);
    }

    const now = Date.now();
    db.prepare(
      `UPDATE withdrawals
       SET status = 'rejected',
           admin_note = ?,
           updated_at = ?,
           processed_at = ?
       WHERE id = ?`
    ).run(cleanReason, now, now, withdrawalId);

    applyLedgerEntry({
      userId: w.user_id,
      type: 'withdrawal_refund',
      amountUnits: w.coins_units,
      reservedDeltaUnits: -w.coins_units,
      refType: 'withdrawal',
      refId: String(withdrawalId),
      note: `Rejected: ${cleanReason}`,
    });

    logAdminAction({
      action: 'withdrawal_rejected',
      category: 'payments',
      target: `#${withdrawalId}`,
      details: {
        user_id: w.user_id,
        amount_inr: formatInr(w.amount_paise),
        coins: formatCoins(w.coins_units),
        reason: cleanReason,
      },
      ip,
    });

    return db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
  });
}

function updateWithdrawalRef({ withdrawalId, paymentRef, note = null, ip = null }) {
  const cleanRef = String(paymentRef || '').trim();
  if (!cleanRef) {
    throw new Error('Payment reference is required.');
  }

  return runImmediate((db) => {
    const w = db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
    if (!w) throw new Error('Withdrawal request not found.');
    if (w.status !== 'paid') {
      throw new Error('Payment reference can only be updated on paid withdrawals.');
    }

    const now = Date.now();
    const cleanNote = note !== null && note !== undefined ? String(note).trim() || null : w.admin_note;
    db.prepare(
      `UPDATE withdrawals SET payment_ref = ?, admin_note = ?, updated_at = ? WHERE id = ?`
    ).run(cleanRef, cleanNote, now, withdrawalId);

    logAdminAction({
      action: 'withdrawal_ref_updated',
      category: 'payments',
      target: `#${withdrawalId}`,
      details: { payment_ref: cleanRef, note: cleanNote },
      ip,
    });

    return db.prepare(`SELECT * FROM withdrawals WHERE id = ?`).get(withdrawalId);
  });
}

function getUserWithdrawals(userId, limit = 10) {
  const db = getDb();
  return db
    .prepare(
      `SELECT * FROM withdrawals WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`
    )
    .all(userId, limit);
}

module.exports = {
  validateUpiId,
  maskUpiId,
  createWithdrawalRequest,
  cancelWithdrawalByUser,
  approveWithdrawal,
  markWithdrawalPaid,
  rejectWithdrawal,
  updateWithdrawalRef,
  getUserWithdrawals,
};
