'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const TEST_DB = path.join(__dirname, '..', 'data', 'test-logic.sqlite');
for (const suffix of ['', '-wal', '-shm']) {
  if (fs.existsSync(TEST_DB + suffix)) fs.unlinkSync(TEST_DB + suffix);
}

const { initDb, getDb, closeDb } = require('../database/db');
initDb(TEST_DB);

const { seedDefaults, saveSettings, parseChannelLink } = require('../services/settings');
const {
  coinsToUnits,
  unitsToCoins,
  formatCoins,
  formatInr,
  calculateCommissionUnits,
  unitsToPaise,
} = require('../services/money');
const {
  getWallet,
  verifyLedgerConsistency,
  adminAdjustBalance,
} = require('../services/ledger');
const {
  validateUpiId,
  maskUpiId,
  createWithdrawalRequest,
  cancelWithdrawalByUser,
  approveWithdrawal,
  markWithdrawalPaid,
  rejectWithdrawal,
} = require('../services/withdrawals');
const {
  registerOrTouchUser,
  completeOnboardingAndReward,
} = require('../bot/referral');
const { encryptSecret, decryptSecret, maskToken } = require('../services/secrets');

seedDefaults();

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

console.log('Running 25 financial & security logic tests...');

test('1. Coin to unit scale (1 coin = 10,000 units)', () => {
  assert.strictEqual(coinsToUnits(25), 250000);
  assert.strictEqual(unitsToCoins(250000), 25);
});

test('2. Exact fractional commission calculation (7.5% of 25 = 1.875)', () => {
  const units = calculateCommissionUnits(coinsToUnits(25), 7.5);
  assert.strictEqual(units, 18750);
  assert.strictEqual(unitsToCoins(units), 1.875);
});

test('3. Indian digit grouping & INR formatting', () => {
  assert.strictEqual(formatCoins(coinsToUnits(100000)), '1,00,000');
  assert.strictEqual(formatInr(unitsToPaise(coinsToUnits(25), 100)), '₹0.25');
  assert.strictEqual(formatInr(100000), '₹1,000');
});

test('4. AES-256-GCM secret encryption & token masking', () => {
  const token = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
  const enc = encryptSecret(token);
  assert.notStrictEqual(enc, token);
  assert.strictEqual(decryptSecret(enc), token);
  assert.strictEqual(maskToken(token), '123456789:••••fghi');
});

test('5. Public & private channel link parsing', () => {
  const pub = parseChannelLink('https://t.me/my_channel');
  assert.strictEqual(pub.channel_username, '@my_channel');
  assert.strictEqual(pub.channel_invite_url, 'https://t.me/my_channel');

  const priv = parseChannelLink('https://t.me/+AbCdEf123', '-1001234567890');
  assert.strictEqual(priv.channel_username, '-1001234567890');
  assert.strictEqual(priv.channel_invite_url, 'https://t.me/+AbCdEf123');
});

test('6. Register User A (organic) with unique 6-7 char ref_code', () => {
  const { user, isNew } = registerOrTouchUser({ id: 1001, username: 'alice', first_name: 'Alice' });
  assert.strictEqual(isNew, true);
  assert.ok(user.ref_code.length >= 6 && user.ref_code.length <= 7);
  assert.strictEqual(user.referred_by, null);
});

test('7. Self-referral is ignored on registration', () => {
  const a = getDb().prepare(`SELECT * FROM users WHERE id = 1001`).get();
  const { user } = registerOrTouchUser({ id: 1001, first_name: 'Alice' }, `r${a.ref_code}`);
  assert.strictEqual(user.referred_by, null);
});

test('8. Register User B referred by A (pending until verified)', () => {
  const a = getDb().prepare(`SELECT * FROM users WHERE id = 1001`).get();
  const { user: b, isNew } = registerOrTouchUser({ id: 1002, username: 'bob', first_name: 'Bob' }, `r${a.ref_code}`);
  assert.strictEqual(isNew, true);
  assert.strictEqual(b.referred_by, 1001);
  assert.strictEqual(getWallet(1001).balance_units, 0);
});

test('9. Existing user cannot be attached to a referrer later', () => {
  const a = getDb().prepare(`SELECT * FROM users WHERE id = 1001`).get();
  registerOrTouchUser({ id: 1009, first_name: 'Existing' });
  const { user } = registerOrTouchUser({ id: 1009, first_name: 'Existing' }, `r${a.ref_code}`);
  assert.strictEqual(user.referred_by, null);
});

test('10. Onboarding completion pays A 25 coins', () => {
  const res = completeOnboardingAndReward(1002);
  assert.strictEqual(res.rewarded, true);
  assert.strictEqual(res.rewardUnits, coinsToUnits(25));
  assert.strictEqual(getWallet(1001).balance_units, coinsToUnits(25));
});

test('11. Duplicate onboarding call is idempotent (no double reward)', () => {
  const res = completeOnboardingAndReward(1002);
  assert.strictEqual(res.rewarded, false);
  assert.strictEqual(getWallet(1001).balance_units, coinsToUnits(25));
});

test('12. Register User C via B -> B gets 25 coins, A gets 2.5 commission (10%)', () => {
  const b = getDb().prepare(`SELECT * FROM users WHERE id = 1002`).get();
  registerOrTouchUser({ id: 1003, username: 'carol', first_name: 'Carol' }, `r${b.ref_code}`);
  const res = completeOnboardingAndReward(1003);
  assert.strictEqual(res.rewarded, true);
  assert.strictEqual(res.referrerId, 1002);
  assert.strictEqual(res.uplineId, 1001);
  assert.strictEqual(res.commissionUnits, coinsToUnits(2.5));
  assert.strictEqual(getWallet(1002).balance_units, coinsToUnits(25));
  assert.strictEqual(getWallet(1001).balance_units, coinsToUnits(27.5));
});

test('13. Single-level commission: D via C pays C & B, A gets nothing', () => {
  const c = getDb().prepare(`SELECT * FROM users WHERE id = 1003`).get();
  registerOrTouchUser({ id: 1004, username: 'dave', first_name: 'Dave' }, `r${c.ref_code}`);
  const res = completeOnboardingAndReward(1004);
  assert.strictEqual(res.referrerId, 1003);
  assert.strictEqual(res.uplineId, 1002);
  assert.strictEqual(getWallet(1001).balance_units, coinsToUnits(27.5));
});

test('14. Blocked referrer earns no reward and referral is rejected', () => {
  getDb().prepare(`UPDATE users SET is_blocked = 1 WHERE id = 1004`).run();
  const d = getDb().prepare(`SELECT * FROM users WHERE id = 1004`).get();
  registerOrTouchUser({ id: 1005, first_name: 'Eve' }, `r${d.ref_code}`);
  const res = completeOnboardingAndReward(1005);
  assert.strictEqual(res.rewarded, false);
  assert.strictEqual(res.rejected, true);
  assert.strictEqual(getWallet(1004).balance_units, 0);
});

test('15. Immutable ledger blocks UPDATE and DELETE on transactions', () => {
  const tx = getDb().prepare(`SELECT id FROM transactions LIMIT 1`).get();
  assert.throws(() => {
    getDb().prepare(`UPDATE transactions SET amount_units = 0 WHERE id = ?`).run(tx.id);
  });
  assert.throws(() => {
    getDb().prepare(`DELETE FROM transactions WHERE id = ?`).run(tx.id);
  });
});

test('16. Admin credit, deduct, and set balance without generating commission', () => {
  const beforeA = getWallet(1001).balance_units;
  const beforeB = getWallet(1002).balance_units; // 27.5 (25 reward + 2.5 commission from D->C)
  adminAdjustBalance({ userId: 1002, action: 'add', coins: 3000, reason: 'Bonus' });
  assert.strictEqual(getWallet(1002).balance_units, beforeB + coinsToUnits(3000));
  assert.strictEqual(getWallet(1001).balance_units, beforeA); // no commission

  adminAdjustBalance({ userId: 1002, action: 'deduct', coins: 27.5, reason: 'Correction' });
  assert.strictEqual(getWallet(1002).balance_units, coinsToUnits(3000));

  adminAdjustBalance({ userId: 1002, action: 'set', coins: 5000, reason: 'Set exact' });
  assert.strictEqual(getWallet(1002).balance_units, coinsToUnits(5000));
});

test('17. Admin deduction cannot take balance below 0', () => {
  assert.throws(() => {
    adminAdjustBalance({ userId: 1002, action: 'deduct', coins: 999999, reason: 'Overdraft' });
  });
});

test('18. Ledger consistency check passes for all users', () => {
  for (const uid of [1001, 1002, 1003, 1004]) {
    const check = verifyLedgerConsistency(uid);
    assert.strictEqual(check.consistent, true);
  }
});

test('19. UPI ID validation & masking', () => {
  assert.strictEqual(validateUpiId('BobBank@okaxis').upi, 'bobbank@okaxis');
  assert.strictEqual(validateUpiId('bad').valid, false);
  assert.strictEqual(maskUpiId('bobbank@okaxis'), 'bo••k@okaxis');
});

test('20. Withdrawal limits & UPI requirement enforced', () => {
  assert.throws(() => createWithdrawalRequest({ userId: 1002, amountRupees: 25 })); // no UPI
  getDb().prepare(`UPDATE users SET upi_id = 'bob@okaxis' WHERE id = 1002`).run();
  assert.throws(() => createWithdrawalRequest({ userId: 1002, amountRupees: 10 })); // below min 25
  assert.throws(() => createWithdrawalRequest({ userId: 1002, amountRupees: 2000 })); // above max 1000
});

test('21. Withdrawal reserve & user cancel refunds coins', () => {
  const w = createWithdrawalRequest({ userId: 1002, amountRupees: 25 });
  assert.strictEqual(w.status, 'pending');
  assert.strictEqual(getWallet(1002).balance_units, coinsToUnits(2500));
  assert.strictEqual(getWallet(1002).reserved_units, coinsToUnits(2500));

  const cancelled = cancelWithdrawalByUser({ userId: 1002, withdrawalId: w.id });
  assert.strictEqual(cancelled.status, 'cancelled');
  assert.strictEqual(getWallet(1002).balance_units, coinsToUnits(5000));
  assert.strictEqual(getWallet(1002).reserved_units, 0);
});

test('22. Admin reject withdrawal requires reason and refunds coins', () => {
  const w = createWithdrawalRequest({ userId: 1002, amountRupees: 25 });
  assert.throws(() => rejectWithdrawal({ withdrawalId: w.id, reason: '' }));
  const rej = rejectWithdrawal({ withdrawalId: w.id, reason: 'Invalid UPI' });
  assert.strictEqual(rej.status, 'rejected');
  assert.strictEqual(getWallet(1002).balance_units, coinsToUnits(5000));
  assert.strictEqual(getWallet(1002).reserved_units, 0);
});

test('23. Admin approve -> mark paid moves reserved to total_withdrawn', () => {
  const w = createWithdrawalRequest({ userId: 1002, amountRupees: 25 });
  const app = approveWithdrawal({ withdrawalId: w.id, note: 'Checked' });
  assert.strictEqual(app.status, 'approved');

  const paid = markWithdrawalPaid({ withdrawalId: w.id, paymentRef: 'UTR123456' });
  assert.strictEqual(paid.status, 'paid');
  assert.strictEqual(paid.payment_ref, 'UTR123456');
  assert.strictEqual(getWallet(1002).reserved_units, 0);
  assert.strictEqual(getWallet(1002).total_withdrawn_units, coinsToUnits(2500));
  assert.strictEqual(verifyLedgerConsistency(1002).consistent, true);
});

test('24. Paid withdrawal cannot be rejected afterwards', () => {
  const paidRow = getDb().prepare(`SELECT id FROM withdrawals WHERE status = 'paid' LIMIT 1`).get();
  assert.throws(() => rejectWithdrawal({ withdrawalId: paidRow.id, reason: 'Too late' }));
});

test('25. Blocked user cannot create withdrawal request', () => {
  getDb().prepare(`UPDATE users SET is_blocked = 1 WHERE id = 1002`).run();
  assert.throws(() => createWithdrawalRequest({ userId: 1002, amountRupees: 25 }));
});

closeDb();
for (const suffix of ['', '-wal', '-shm']) {
  if (fs.existsSync(TEST_DB + suffix)) fs.unlinkSync(TEST_DB + suffix);
}

console.log(`\nAll ${passed}/25 tests passed.`);
