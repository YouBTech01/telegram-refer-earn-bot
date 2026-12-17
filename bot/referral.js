'use strict';

const crypto = require('crypto');
const { getDb, runImmediate } = require('../database/db');
const { getNumericSetting } = require('../services/settings');
const { coinsToUnits, calculateCommissionUnits } = require('../services/money');
const { applyLedgerEntry, ensureWallet } = require('../services/ledger');

const REF_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function generateUniqueRefCode(db) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const len = attempt < 10 ? 6 : 7;
    const bytes = crypto.randomBytes(len);
    let code = '';
    for (let i = 0; i < len; i++) {
      code += REF_ALPHABET[bytes[i] % REF_ALPHABET.length];
    }
    const existing = db.prepare(`SELECT 1 FROM users WHERE ref_code = ?`).get(code);
    if (!existing) return code;
  }
  throw new Error('Failed to generate unique referral code');
}

function wouldCreateCycle(db, userId, candidateReferrerId) {
  if (userId === candidateReferrerId) return true;
  const visited = new Set([userId]);
  let curr = candidateReferrerId;
  let depth = 0;
  while (curr && depth < 100) {
    if (visited.has(curr)) return true;
    visited.add(curr);
    const row = db.prepare(`SELECT referred_by FROM users WHERE id = ?`).get(curr);
    curr = row ? row.referred_by : null;
    depth++;
  }
  return false;
}

function registerOrTouchUser(tgUser, startPayload = '') {
  const userId = Number(tgUser.id);
  const username = tgUser.username || null;
  const firstName = tgUser.first_name || 'User';
  const lastName = tgUser.last_name || null;

  return runImmediate((db) => {
    const now = Date.now();
    const existing = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
    if (existing) {
      db.prepare(
        `UPDATE users SET username = ?, first_name = ?, last_name = ?, last_active_at = ? WHERE id = ?`
      ).run(username, firstName, lastName, now, userId);
      ensureWallet(userId, now);
      const updated = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
      return { user: updated, isNew: false };
    }

    let referrerId = null;
    const payload = String(startPayload || '').trim();
    if (payload.startsWith('r') && payload.length > 1) {
      const refCode = payload.slice(1).toLowerCase();
      const referrer = db.prepare(`SELECT id FROM users WHERE ref_code = ?`).get(refCode);
      if (referrer && referrer.id !== userId && !wouldCreateCycle(db, userId, referrer.id)) {
        referrerId = referrer.id;
      }
    }

    const refCode = generateUniqueRefCode(db);
    db.prepare(
      `INSERT INTO users (
        id, username, first_name, last_name, ref_code, referred_by,
        is_verified, is_blocked, last_membership_check, created_at, last_active_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)`
    ).run(userId, username, firstName, lastName, refCode, referrerId, now, now);

    ensureWallet(userId, now);

    if (referrerId) {
      db.prepare(
        `INSERT INTO referrals (referrer_id, referred_id, status, created_at) VALUES (?, ?, 'pending', ?)`
      ).run(referrerId, userId, now);
    }

    const created = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
    return { user: created, isNew: true };
  });
}

function completeOnboardingAndReward(userId) {
  return runImmediate((db) => {
    const now = Date.now();
    db.prepare(
      `UPDATE users SET is_verified = 1, last_membership_check = ? WHERE id = ?`
    ).run(now, userId);

    const referral = db
      .prepare(`SELECT * FROM referrals WHERE referred_id = ? AND status = 'pending'`)
      .get(userId);

    if (!referral) {
      return { rewarded: false };
    }

    const referrer = db
      .prepare(`SELECT id, referred_by, is_blocked FROM users WHERE id = ?`)
      .get(referral.referrer_id);

    if (!referrer || referrer.is_blocked) {
      db.prepare(
        `UPDATE referrals SET status = 'rejected', completed_at = ? WHERE id = ?`
      ).run(now, referral.id);
      return { rewarded: false, rejected: true };
    }

    const rewardCoins = getNumericSetting('referral_reward', 25);
    const commissionPct = getNumericSetting('commission_percent', 10);
    const rewardUnits = coinsToUnits(rewardCoins);

    let uplineId = null;
    let commissionUnits = 0;

    if (referrer.referred_by) {
      const upline = db
        .prepare(`SELECT id, is_blocked FROM users WHERE id = ?`)
        .get(referrer.referred_by);
      if (upline && !upline.is_blocked && rewardUnits > 0) {
        commissionUnits = calculateCommissionUnits(rewardUnits, commissionPct);
        if (commissionUnits > 0) {
          uplineId = upline.id;
        }
      }
    }

    db.prepare(
      `UPDATE referrals
       SET status = 'completed',
           reward_units = ?,
           commission_units = ?,
           upline_id = ?,
           completed_at = ?
       WHERE id = ?`
    ).run(rewardUnits, commissionUnits, uplineId, now, referral.id);

    if (rewardUnits > 0) {
      applyLedgerEntry({
        userId: referrer.id,
        type: 'referral_reward',
        amountUnits: rewardUnits,
        earnedDeltaUnits: rewardUnits,
        refType: 'referral',
        refId: String(referral.id),
        sourceUserId: userId,
        note: `Referral reward for user ${userId}`,
      });
    }

    if (uplineId && commissionUnits > 0) {
      applyLedgerEntry({
        userId: uplineId,
        type: 'commission',
        amountUnits: commissionUnits,
        earnedDeltaUnits: commissionUnits,
        commissionDeltaUnits: commissionUnits,
        refType: 'referral',
        refId: String(referral.id),
        sourceUserId: referrer.id,
        note: `Lifetime commission (${commissionPct}%) from user ${referrer.id}`,
      });
    }

    return {
      rewarded: true,
      referralId: referral.id,
      referrerId: referrer.id,
      rewardUnits,
      uplineId,
      commissionUnits,
    };
  });
}

function getUserReferralStats(userId) {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT
         COUNT(*) AS total_direct,
         SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS successful,
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
         COALESCE(SUM(CASE WHEN status = 'completed' THEN reward_units ELSE 0 END), 0) AS reward_units
       FROM referrals
       WHERE referrer_id = ?`
    )
    .get(userId);

  const wallet = db
    .prepare(`SELECT total_commission_units FROM wallets WHERE user_id = ?`)
    .get(userId);

  return {
    totalDirect: Number(row?.total_direct || 0),
    successful: Number(row?.successful || 0),
    pending: Number(row?.pending || 0),
    rejected: Number(row?.rejected || 0),
    rewardEarnedUnits: Number(row?.reward_units || 0),
    commissionEarnedUnits: Number(wallet?.total_commission_units || 0),
  };
}

module.exports = {
  generateUniqueRefCode,
  registerOrTouchUser,
  completeOnboardingAndReward,
  getUserReferralStats,
};
