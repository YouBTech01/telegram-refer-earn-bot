'use strict';

const crypto = require('crypto');
const { getDb } = require('../database/db');
const {
  getSetting,
  getNumericSetting,
  getBoolSetting,
  getSupportUrl,
  renderTemplate,
  escapeHtml,
} = require('../services/settings');
const {
  coinsToUnits,
  formatCoins,
  unitsToPaise,
  rupeesToUnits,
  formatInr,
  calculateCommissionUnits,
} = require('../services/money');
const { getWallet } = require('../services/ledger');
const {
  validateUpiId,
  maskUpiId,
  createWithdrawalRequest,
  cancelWithdrawalByUser,
  getUserWithdrawals,
} = require('../services/withdrawals');
const {
  registerOrTouchUser,
  completeOnboardingAndReward,
  getUserReferralStats,
} = require('./referral');
const kb = require('./keyboards');

const HELP_KEY_MAP = {
  how_it_works: 'text_help_how_it_works',
  how_to_earn: 'text_help_how_to_earn',
  how_to_refer: 'text_help_how_to_refer',
  commission: 'text_help_commission',
  how_to_withdraw: 'text_help_how_to_withdraw',
  min_withdrawal: 'text_help_min_withdrawal',
  contact_support: 'text_help_contact_support',
};

const STATUS_BADGE = {
  pending: '⏳ Pending',
  approved: '✅ Approved',
  paid: '💸 Paid',
  rejected: '❌ Rejected',
  cancelled: '✖️ Cancelled',
};

function stripHtml(html) {
  return String(html || '').replace(/<[^>]+>/g, '');
}

async function sendOrEdit(ctx, text, replyMarkup, { forceNew = false } = {}) {
  const extra = {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: replyMarkup,
  };

  if (!forceNew && ctx.callbackQuery && ctx.callbackQuery.message) {
    try {
      await ctx.editMessageText(text, extra);
      return;
    } catch (err) {
      const desc = err?.response?.description || err?.message || '';
      if (desc.includes('message is not modified')) {
        return;
      }
      if (desc.includes("can't parse entities")) {
        try {
          await ctx.editMessageText(stripHtml(text), {
            disable_web_page_preview: true,
            reply_markup: replyMarkup,
          });
          return;
        } catch (_) {
          // fall through to reply
        }
      }
    }
  }

  try {
    await ctx.reply(text, extra);
  } catch (err) {
    const desc = err?.response?.description || err?.message || '';
    if (desc.includes("can't parse entities")) {
      await ctx.reply(stripHtml(text), {
        disable_web_page_preview: true,
        reply_markup: replyMarkup,
      });
    } else {
      throw err;
    }
  }
}

async function notifyUser(telegram, userId, htmlText) {
  if (!telegram || !userId) return;
  try {
    await telegram.sendMessage(userId, htmlText, {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
  } catch (err) {
    const desc = err?.response?.description || err?.message || '';
    if (desc.includes("can't parse entities")) {
      try {
        await telegram.sendMessage(userId, stripHtml(htmlText), {
          disable_web_page_preview: true,
        });
      } catch (_) {
        // user may have blocked the bot
      }
    }
  }
}

function setUserState(userId, state, stateData = null) {
  const db = getDb();
  const dataStr = stateData ? JSON.stringify(stateData) : null;
  db.prepare(`UPDATE users SET state = ?, state_data = ? WHERE id = ?`).run(
    state,
    dataStr,
    userId
  );
}

function clearUserState(userId) {
  setUserState(userId, null, null);
}

function explainChannelError(err) {
  const msg = err?.response?.description || err?.message || 'Unknown error';
  if (msg.toLowerCase().includes('member list is inaccessible')) {
    return 'Bot is not an administrator of the channel. Go to Channel → Administrators → Add Admin → choose your bot → Save.';
  }
  if (msg.toLowerCase().includes('chat not found')) {
    return 'Channel not found. Check the channel link or private Channel ID (-100...).';
  }
  return msg;
}

async function checkChannelMembership(ctx, user, botManager, force = false) {
  const channelId = getSetting('channel_username', '').trim();
  if (!channelId) {
    return { ok: true, joined: true };
  }

  const recheckMinutes = getNumericSetting('membership_recheck_minutes', 10);
  const now = Date.now();

  if (
    !force &&
    user.is_verified === 1 &&
    recheckMinutes > 0 &&
    now - Number(user.last_membership_check || 0) < recheckMinutes * 60 * 1000
  ) {
    return { ok: true, joined: true };
  }

  try {
    const member = await ctx.telegram.getChatMember(channelId, user.id);
    if (botManager) botManager.setChannelStatus(true, null);

    const status = member?.status;
    const joined =
      status === 'creator' ||
      status === 'administrator' ||
      status === 'member' ||
      (status === 'restricted' && member?.is_member === true);

    const db = getDb();
    db.prepare(`UPDATE users SET last_membership_check = ?, is_verified = ? WHERE id = ?`).run(
      now,
      joined ? 1 : 0,
      user.id
    );

    return { ok: true, joined };
  } catch (err) {
    const reason = explainChannelError(err);
    if (botManager) botManager.setChannelStatus(false, reason);
    return { ok: false, joined: false, error: reason };
  }
}

async function showJoinScreen(ctx, user, { isError = false, forceNew = false } = {}) {
  const inviteUrl = getSetting('channel_invite_url', '');
  const key = isError ? 'text_not_joined' : 'text_subscription_instructions';
  const text = renderTemplate(key, { first_name: user.first_name });
  await sendOrEdit(ctx, text, kb.joinChannelKeyboard(inviteUrl), { forceNew });
}

async function showMainMenu(ctx, user, { forceNew = false } = {}) {
  clearUserState(user.id);
  const text = renderTemplate('text_main_menu', { first_name: user.first_name });
  await sendOrEdit(ctx, text, kb.mainMenuKeyboard(), { forceNew });
}

async function showReferScreen(ctx, user) {
  const botUsername = getSetting('bot_username', '') || ctx.botInfo?.username || '';
  const refLink = botUsername
    ? `https://t.me/${botUsername}?start=r${user.ref_code}`
    : `r${user.ref_code}`;

  const stats = getUserReferralStats(user.id);
  const rewardCoins = getNumericSetting('referral_reward', 25);
  const commissionPct = getNumericSetting('commission_percent', 10);
  const coinsPerRupee = getNumericSetting('coins_per_rupee', 100);
  const rewardUnits = coinsToUnits(rewardCoins);
  const rewardInr = formatInr(unitsToPaise(rewardUnits, coinsPerRupee));
  const instructions = renderTemplate('text_referral_instructions', {
    first_name: user.first_name,
  });

  const text = [
    `👥 <b>Refer &amp; Earn</b>`,
    ``,
    `🔗 <b>Your Referral Link (tap to copy):</b>`,
    `<code>${escapeHtml(refLink)}</code>`,
    ``,
    `📊 <b>Your Stats:</b>`,
    `• Direct Referrals: <b>${stats.totalDirect}</b>`,
    `• Successful: <b>${stats.successful}</b> (⏳ Pending: ${stats.pending})`,
    `• Coins from Referrals: <b>${formatCoins(stats.rewardEarnedUnits)} 🪙</b>`,
    `• Lifetime Commission: <b>${formatCoins(stats.commissionEarnedUnits)} 🪙</b>`,
    `• Total Referral Earnings: <b>${formatCoins(stats.rewardEarnedUnits + stats.commissionEarnedUnits)} 🪙</b>`,
    ``,
    `🎁 <b>Reward:</b> ${formatCoins(rewardUnits)} 🪙 (${rewardInr}) per referral + <b>${commissionPct}%</b> lifetime commission`,
    ``,
    instructions,
  ].join('\n');

  const shareMessage = `Join using my link and earn rewards! ${refLink}`;
  await sendOrEdit(ctx, text, kb.referKeyboard(refLink, shareMessage));
}

async function showWalletScreen(ctx, user) {
  clearUserState(user.id);
  const wallet = getWallet(user.id);
  const coinsPerRupee = getNumericSetting('coins_per_rupee', 100);

  const availPaise = unitsToPaise(wallet.balance_units, coinsPerRupee);
  const reservedPaise = unitsToPaise(wallet.reserved_units, coinsPerRupee);
  const maskedUpi = user.upi_id ? maskUpiId(user.upi_id) : 'Not set';
  const walletInfo = renderTemplate('text_wallet_info', { first_name: user.first_name });

  const text = [
    `💰 <b>Your Wallet</b>`,
    ``,
    `• Available Balance: <b>${formatCoins(wallet.balance_units)} 🪙</b> (${formatInr(availPaise)})`,
    `• Pending Withdrawal: <b>${formatCoins(wallet.reserved_units)} 🪙</b> (${formatInr(reservedPaise)})`,
    `• Total Earned: <b>${formatCoins(wallet.total_earned_units)} 🪙</b>`,
    `• Total Withdrawn: <b>${formatCoins(wallet.total_withdrawn_units)} 🪙</b>`,
    `• Saved UPI ID: <code>${escapeHtml(maskedUpi)}</code>`,
    `• Conversion Rate: <b>${coinsPerRupee} 🪙 = ₹1</b>`,
    ``,
    walletInfo,
  ].join('\n');

  await sendOrEdit(ctx, text, kb.walletKeyboard(Boolean(user.upi_id)));
}

async function showConversionRatesScreen(ctx) {
  const coinsPerRupee = getNumericSetting('coins_per_rupee', 100);
  const rewardCoins = getNumericSetting('referral_reward', 25);
  const rewardUnits = coinsToUnits(rewardCoins);
  const rewardInr = formatInr(unitsToPaise(rewardUnits, coinsPerRupee));

  const rupeesTiers = [1, 5, 10, 25, 50, 100, 250, 500, 1000];
  const lines = rupeesTiers.map((r) => {
    const c = r * coinsPerRupee;
    return `• <b>${c.toLocaleString('en-IN')} 🪙</b> = <b>₹${r.toLocaleString('en-IN')}</b>`;
  });

  const text = [
    `📊 <b>Coin Conversion Rates</b>`,
    ``,
    `Rate: <b>${coinsPerRupee.toLocaleString('en-IN')} 🪙 = ₹1</b>`,
    `1 Successful Referral: <b>${formatCoins(rewardUnits)} 🪙 = ${rewardInr}</b>`,
    ``,
    ...lines,
  ].join('\n');

  await sendOrEdit(ctx, text, kb.ratesKeyboard());
}

async function showWithdrawScreen(ctx, user) {
  clearUserState(user.id);
  const wallet = getWallet(user.id);
  const coinsPerRupee = getNumericSetting('coins_per_rupee', 100);
  const minW = getNumericSetting('min_withdrawal', 25);
  const maxW = getNumericSetting('max_withdrawal', 1000);

  const availPaise = unitsToPaise(wallet.balance_units, coinsPerRupee);
  const availRupees = Math.floor(availPaise / 100);
  const reservedPaise = unitsToPaise(wallet.reserved_units, coinsPerRupee);
  const minCoinsUnits = rupeesToUnits(minW, coinsPerRupee);
  const maskedUpi = user.upi_id ? maskUpiId(user.upi_id) : 'Not set';
  const instructions = renderTemplate('text_withdrawal_instructions', {
    first_name: user.first_name,
  });

  const lines = [
    `💸 <b>Payment Request</b>`,
    ``,
    `• Available Balance: <b>${formatCoins(wallet.balance_units)} 🪙</b> (${formatInr(availPaise)})`,
    `• Pending Withdrawal: <b>${formatCoins(wallet.reserved_units)} 🪙</b> (${formatInr(reservedPaise)})`,
    `• Saved UPI ID: <code>${escapeHtml(maskedUpi)}</code>`,
    `• Limits: <b>₹${minW.toLocaleString('en-IN')} – ₹${maxW.toLocaleString('en-IN')}</b>`,
  ];

  if (!user.upi_id) {
    lines.push('', '⚠️ Please set your UPI ID first to request a withdrawal.');
  } else if (wallet.balance_units < minCoinsUnits) {
    const needed = minCoinsUnits - wallet.balance_units;
    lines.push(
      '',
      `⚠️ You need <b>${formatCoins(needed)} 🪙</b> more to reach the minimum withdrawal of ₹${minW}.`
    );
  } else {
    lines.push('', instructions);
  }

  await sendOrEdit(
    ctx,
    lines.join('\n'),
    kb.withdrawKeyboard({
      balanceRupees: availRupees,
      minW,
      maxW,
      hasUpi: Boolean(user.upi_id),
    })
  );
}

async function showConfirmWithdrawal(ctx, user, amountRupees) {
  const wallet = getWallet(user.id);
  const coinsPerRupee = getNumericSetting('coins_per_rupee', 100);
  const minW = getNumericSetting('min_withdrawal', 25);
  const maxW = getNumericSetting('max_withdrawal', 1000);

  if (!user.upi_id) {
    await showWithdrawScreen(ctx, user);
    return;
  }
  if (!Number.isInteger(amountRupees) || amountRupees < minW || amountRupees > maxW) {
    await sendOrEdit(
      ctx,
      `❌ Amount must be a whole number between ₹${minW} and ₹${maxW}.`,
      kb.cancelInputKeyboard('menu:withdraw')
    );
    return;
  }

  const coinsUnits = rupeesToUnits(amountRupees, coinsPerRupee);
  if (wallet.balance_units < coinsUnits) {
    const needed = coinsUnits - wallet.balance_units;
    await sendOrEdit(
      ctx,
      `❌ Insufficient balance. You need <b>${formatCoins(needed)} 🪙</b> more for ₹${amountRupees}.`,
      kb.cancelInputKeyboard('menu:withdraw')
    );
    return;
  }

  const token = crypto.randomBytes(6).toString('hex');
  setUserState(user.id, 'confirm_withdraw', {
    token,
    amountRupees,
    expiresAt: Date.now() + 10 * 60 * 1000,
  });

  const remainingUnits = wallet.balance_units - coinsUnits;
  const text = [
    `✅ <b>Confirm Withdrawal</b>`,
    ``,
    `• Amount: <b>₹${amountRupees.toLocaleString('en-IN')}</b>`,
    `• Coins: <b>${formatCoins(coinsUnits)} 🪙</b>`,
    `• UPI ID: <code>${escapeHtml(maskUpiId(user.upi_id))}</code>`,
    `• Balance After Request: <b>${formatCoins(remainingUnits)} 🪙</b>`,
    ``,
    `Tap <b>✅ Confirm Request</b> to submit.`,
  ].join('\n');

  await sendOrEdit(ctx, text, kb.confirmWithdrawKeyboard(token));
}

async function showWithdrawalHistory(ctx, user) {
  const rows = getUserWithdrawals(user.id, 10);
  if (rows.length === 0) {
    await sendOrEdit(
      ctx,
      `🧾 <b>Withdrawal History</b>\n\nYou have no withdrawal requests yet.`,
      kb.withdrawalHistoryKeyboard([])
    );
    return;
  }

  const pendingIds = [];
  const lines = [`🧾 <b>Withdrawal History (Last 10)</b>`, ``];

  for (const w of rows) {
    if (w.status === 'pending') pendingIds.push(w.id);
    const dateStr = new Date(w.created_at).toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
    const badge = STATUS_BADGE[w.status] || w.status;
    let line = `#${w.id} · <b>${formatInr(w.amount_paise)}</b> (${formatCoins(w.coins_units)} 🪙) · ${badge} · ${dateStr}`;
    if (w.status === 'paid' && w.payment_ref) {
      line += `\n   Ref: <code>${escapeHtml(w.payment_ref)}</code>`;
    }
    if (w.status === 'rejected' && w.admin_note) {
      line += `\n   Reason: ${escapeHtml(w.admin_note)}`;
    }
    lines.push(line);
  }

  await sendOrEdit(ctx, lines.join('\n'), kb.withdrawalHistoryKeyboard(pendingIds));
}

async function handleRewardNotifications(telegram, rewardResult) {
  if (!rewardResult || !rewardResult.rewarded) return;
  if (rewardResult.referrerId && rewardResult.rewardUnits > 0) {
    await notifyUser(
      telegram,
      rewardResult.referrerId,
      `🎉 New successful referral! +${formatCoins(rewardResult.rewardUnits)} 🪙`
    );
  }
  if (rewardResult.uplineId && rewardResult.commissionUnits > 0) {
    await notifyUser(
      telegram,
      rewardResult.uplineId,
      `💸 Lifetime commission earned! +${formatCoins(rewardResult.commissionUnits)} 🪙`
    );
  }
}

function registerBotHandlers(bot, botManager) {
  // Private chats only + maintenance / blocked guard
  bot.use(async (ctx, next) => {
    if (!ctx.chat || ctx.chat.type !== 'private') {
      return;
    }
    if (!ctx.from) return;

    const payload = ctx.startPayload || '';
    const { user } = registerOrTouchUser(ctx.from, payload);
    ctx.state.dbUser = user;

    if (!getBoolSetting('bot_enabled', true)) {
      if (ctx.callbackQuery) {
        await ctx.answerCbQuery().catch(() => {});
      }
      const msg = renderTemplate('text_maintenance', { first_name: user.first_name });
      await sendOrEdit(ctx, msg, undefined, { forceNew: !ctx.callbackQuery });
      return;
    }

    if (user.is_blocked) {
      if (ctx.callbackQuery) {
        await ctx.answerCbQuery().catch(() => {});
      }
      const msg = renderTemplate('text_blocked', { first_name: user.first_name });
      await sendOrEdit(ctx, msg, undefined, { forceNew: !ctx.callbackQuery });
      return;
    }

    return next();
  });

  bot.start(async (ctx) => {
    const user = ctx.state.dbUser;
    clearUserState(user.id);

    const welcome = renderTemplate('text_welcome', { first_name: user.first_name });
    await ctx.reply(welcome, { parse_mode: 'HTML', disable_web_page_preview: true }).catch(async () => {
      await ctx.reply(stripHtml(welcome), { disable_web_page_preview: true });
    });

    const check = await checkChannelMembership(ctx, user, botManager, true);
    if (!check.ok) {
      await sendOrEdit(
        ctx,
        '⚠️ We could not verify your subscription right now. Please try again shortly.',
        kb.joinChannelKeyboard(getSetting('channel_invite_url', '')),
        { forceNew: true }
      );
      return;
    }

    if (!check.joined) {
      await showJoinScreen(ctx, user, { isError: false, forceNew: true });
      return;
    }

    const rewardResult = completeOnboardingAndReward(user.id);
    await handleRewardNotifications(ctx.telegram, rewardResult);
    await showMainMenu(ctx, user, { forceNew: true });
  });

  bot.on('callback_query', async (ctx) => {
    const data = ctx.callbackQuery?.data || '';
    await ctx.answerCbQuery().catch(() => {});

    if (!/^[a-z0-9:_-]{1,40}$/.test(data)) {
      return;
    }

    const user = getDb().prepare(`SELECT * FROM users WHERE id = ?`).get(ctx.state.dbUser.id);
    if (!user) return;

    // Recheck button always forces a fresh check
    if (data === 'recheck') {
      const check = await checkChannelMembership(ctx, user, botManager, true);
      if (!check.ok) {
        await sendOrEdit(
          ctx,
          '⚠️ We could not verify your subscription right now. Please try again shortly.',
          kb.joinChannelKeyboard(getSetting('channel_invite_url', ''))
        );
        return;
      }
      if (!check.joined) {
        await showJoinScreen(ctx, user, { isError: true });
        return;
      }
      const rewardResult = completeOnboardingAndReward(user.id);
      await handleRewardNotifications(ctx.telegram, rewardResult);
      await showMainMenu(ctx, user);
      return;
    }

    // All other actions respect configured recheck interval
    const check = await checkChannelMembership(ctx, user, botManager, false);
    if (!check.ok) {
      await sendOrEdit(
        ctx,
        '⚠️ We could not verify your subscription right now. Please try again shortly.',
        kb.joinChannelKeyboard(getSetting('channel_invite_url', ''))
      );
      return;
    }
    if (!check.joined) {
      clearUserState(user.id);
      await showJoinScreen(ctx, user, { isError: true });
      return;
    }

    // Route callbacks
    if (data === 'menu:main') {
      await showMainMenu(ctx, user);
    } else if (data === 'menu:refer') {
      await showReferScreen(ctx, user);
    } else if (data === 'menu:wallet') {
      await showWalletScreen(ctx, user);
    } else if (data === 'menu:withdraw') {
      await showWithdrawScreen(ctx, user);
    } else if (data === 'menu:help') {
      const text = renderTemplate('text_help_intro', { first_name: user.first_name });
      await sendOrEdit(ctx, text, kb.helpMenuKeyboard());
    } else if (data.startsWith('cancel:')) {
      const target = data.slice('cancel:'.length);
      clearUserState(user.id);
      if (target === 'menu:withdraw') {
        await showWithdrawScreen(ctx, user);
      } else {
        await showWalletScreen(ctx, user);
      }
    } else if (data === 'wallet:rates') {
      await showConversionRatesScreen(ctx);
    } else if (data === 'wallet:upi') {
      setUserState(user.id, 'awaiting_upi');
      await sendOrEdit(
        ctx,
        `🏦 <b>Set UPI ID</b>\n\nPlease type your UPI ID (e.g. <code>name@bank</code>):`,
        kb.cancelInputKeyboard('menu:wallet')
      );
    } else if (data === 'w:custom') {
      const minW = getNumericSetting('min_withdrawal', 25);
      const maxW = getNumericSetting('max_withdrawal', 1000);
      setUserState(user.id, 'awaiting_custom_amount');
      await sendOrEdit(
        ctx,
        `⌨️ <b>Enter Withdrawal Amount</b>\n\nType a whole rupee amount between <b>₹${minW}</b> and <b>₹${maxW}</b>:`,
        kb.cancelInputKeyboard('menu:withdraw')
      );
    } else if (data.startsWith('w:amt:')) {
      const amt = Number(data.slice('w:amt:'.length));
      await showConfirmWithdrawal(ctx, user, amt);
    } else if (data.startsWith('w:ok:')) {
      const token = data.slice('w:ok:'.length);
      let stateData = null;
      try {
        stateData = user.state_data ? JSON.parse(user.state_data) : null;
      } catch (_) {
        stateData = null;
      }

      if (
        user.state !== 'confirm_withdraw' ||
        !stateData ||
        stateData.token !== token ||
        Date.now() > Number(stateData.expiresAt || 0)
      ) {
        await showWithdrawScreen(ctx, user);
        return;
      }

      // Clear state immediately to prevent double-tap
      clearUserState(user.id);

      try {
        const w = createWithdrawalRequest({
          userId: user.id,
          amountRupees: stateData.amountRupees,
        });
        await sendOrEdit(
          ctx,
          `✅ <b>Withdrawal Request #${w.id} Submitted</b>\n\n• Amount: <b>${formatInr(w.amount_paise)}</b> (${formatCoins(w.coins_units)} 🪙)\n• UPI ID: <code>${escapeHtml(maskUpiId(w.upi_id))}</code>\n• Status: ⏳ Pending\n\nYou will be notified here once processed.`,
          kb.withdrawalHistoryKeyboard([w.id])
        );
      } catch (err) {
        await sendOrEdit(
          ctx,
          `❌ ${escapeHtml(err.message)}`,
          kb.cancelInputKeyboard('menu:withdraw')
        );
      }
    } else if (data === 'w:history') {
      await showWithdrawalHistory(ctx, user);
    } else if (data.startsWith('w:creq:')) {
      const id = Number(data.slice('w:creq:'.length));
      if (!Number.isInteger(id) || id <= 0) return;
      await sendOrEdit(
        ctx,
        `❓ Are you sure you want to cancel withdrawal request <b>#${id}</b> and refund the coins to your wallet?`,
        kb.confirmCancelWithdrawalKeyboard(id)
      );
    } else if (data.startsWith('w:cok:')) {
      const id = Number(data.slice('w:cok:'.length));
      if (!Number.isInteger(id) || id <= 0) return;
      try {
        const w = cancelWithdrawalByUser({ userId: user.id, withdrawalId: id });
        await sendOrEdit(
          ctx,
          `✖️ <b>Request #${w.id} Cancelled</b>\n\n<b>${formatCoins(w.coins_units)} 🪙</b> has been refunded to your available balance.`,
          kb.withdrawalHistoryKeyboard([])
        );
      } catch (err) {
        await sendOrEdit(
          ctx,
          `❌ ${escapeHtml(err.message)}`,
          kb.withdrawalHistoryKeyboard([])
        );
      }
    } else if (data.startsWith('help:')) {
      const topic = data.slice('help:'.length);
      const textKey = HELP_KEY_MAP[topic];
      if (!textKey) return;
      const text = renderTemplate(textKey, { first_name: user.first_name });
      const supportUrl =
        topic === 'contact_support'
          ? getSupportUrl(getSetting('support_username', ''))
          : '';
      await sendOrEdit(ctx, text, kb.helpTopicKeyboard(supportUrl));
    }
  });

  bot.on('text', async (ctx) => {
    const user = getDb().prepare(`SELECT * FROM users WHERE id = ?`).get(ctx.state.dbUser.id);
    if (!user) return;

    const check = await checkChannelMembership(ctx, user, botManager, false);
    if (!check.ok) {
      await sendOrEdit(
        ctx,
        '⚠️ We could not verify your subscription right now. Please try again shortly.',
        kb.joinChannelKeyboard(getSetting('channel_invite_url', '')),
        { forceNew: true }
      );
      return;
    }
    if (!check.joined) {
      clearUserState(user.id);
      await showJoinScreen(ctx, user, { isError: true, forceNew: true });
      return;
    }

    const input = (ctx.message?.text || '').trim();

    if (user.state === 'awaiting_upi') {
      const checkUpi = validateUpiId(input);
      if (!checkUpi.valid) {
        await sendOrEdit(
          ctx,
          `❌ ${escapeHtml(checkUpi.error)}\n\nPlease enter a valid UPI ID (e.g. <code>name@bank</code>):`,
          kb.cancelInputKeyboard('menu:wallet'),
          { forceNew: true }
        );
        return;
      }
      getDb().prepare(`UPDATE users SET upi_id = ?, state = NULL, state_data = NULL WHERE id = ?`).run(
        checkUpi.upi,
        user.id
      );
      const updatedUser = getDb().prepare(`SELECT * FROM users WHERE id = ?`).get(user.id);
      await showWalletScreen(ctx, updatedUser);
      return;
    }

    if (user.state === 'awaiting_custom_amount') {
      const cleaned = input.replace(/[₹,\s]/g, '');
      if (!/^\d+$/.test(cleaned)) {
        await sendOrEdit(
          ctx,
          `❌ Please enter a valid whole rupee amount (e.g. <code>100</code>):`,
          kb.cancelInputKeyboard('menu:withdraw'),
          { forceNew: true }
        );
        return;
      }
      const rupees = Number(cleaned);
      await showConfirmWithdrawal(ctx, user, rupees);
      return;
    }

    // Any other plain text shows the main menu
    await showMainMenu(ctx, user, { forceNew: true });
  });
}

module.exports = {
  registerBotHandlers,
  notifyUser,
  explainChannelError,
};
