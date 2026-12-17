'use strict';

function joinChannelKeyboard(channelInviteUrl) {
  const rows = [];
  if (channelInviteUrl) {
    rows.push([{ text: '📢 Join Channel', url: channelInviteUrl }]);
  }
  rows.push([{ text: '✅ I Have Joined – Recheck', callback_data: 'recheck' }]);
  return { inline_keyboard: rows };
}

function mainMenuKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '👥 Refer & Earn', callback_data: 'menu:refer' },
        { text: '💰 Wallet', callback_data: 'menu:wallet' },
      ],
      [
        { text: '💸 Payment Request', callback_data: 'menu:withdraw' },
        { text: '❓ Help & Support', callback_data: 'menu:help' },
      ],
    ],
  };
}

function referKeyboard(refLink, shareMessage) {
  const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(refLink)}&text=${encodeURIComponent(shareMessage)}`;
  return {
    inline_keyboard: [
      [
        { text: '📋 Copy Referral Link', copy_text: { text: refLink } },
        { text: '📤 Share Referral Link', url: shareUrl },
      ],
      [{ text: '🏠 Main Menu', callback_data: 'menu:main' }],
    ],
  };
}

function walletKeyboard(hasUpi) {
  return {
    inline_keyboard: [
      [
        {
          text: hasUpi ? '🏦 Update UPI ID' : '🏦 Set UPI ID for Withdrawal',
          callback_data: 'wallet:upi',
        },
      ],
      [{ text: '📊 Coin Conversion Rates', callback_data: 'wallet:rates' }],
      [
        { text: '💸 Payment Request', callback_data: 'menu:withdraw' },
        { text: '🏠 Main Menu', callback_data: 'menu:main' },
      ],
    ],
  };
}

function ratesKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '⬅️ Back to Wallet', callback_data: 'menu:wallet' },
        { text: '🏠 Main Menu', callback_data: 'menu:main' },
      ],
    ],
  };
}

function cancelInputKeyboard(backTarget = 'menu:wallet') {
  return {
    inline_keyboard: [[{ text: '✖️ Cancel', callback_data: `cancel:${backTarget}` }]],
  };
}

function withdrawKeyboard({ balanceRupees, minW, maxW, hasUpi }) {
  const rows = [];
  if (hasUpi && balanceRupees >= minW) {
    const candidates = Array.from(new Set([minW, 50, 100, 250, 500, 1000]))
      .filter((v) => v >= minW && v <= maxW && v <= balanceRupees)
      .sort((a, b) => a - b);

    for (let i = 0; i < candidates.length; i += 3) {
      rows.push(
        candidates.slice(i, i + 3).map((amt) => ({
          text: `₹${amt.toLocaleString('en-IN')}`,
          callback_data: `w:amt:${amt}`,
        }))
      );
    }

    const maxPossible = Math.min(maxW, Math.floor(balanceRupees));
    if (maxPossible >= minW) {
      rows.push([
        {
          text: `💯 Withdraw max (₹${maxPossible.toLocaleString('en-IN')})`,
          callback_data: `w:amt:${maxPossible}`,
        },
      ]);
    }
    rows.push([{ text: '⌨️ Enter custom amount', callback_data: 'w:custom' }]);
  } else if (!hasUpi) {
    rows.push([{ text: '🏦 Set UPI ID for Withdrawal', callback_data: 'wallet:upi' }]);
  }

  rows.push([{ text: '🧾 Withdrawal History', callback_data: 'w:history' }]);
  rows.push([{ text: '🏠 Main Menu', callback_data: 'menu:main' }]);
  return { inline_keyboard: rows };
}

function confirmWithdrawKeyboard(token) {
  return {
    inline_keyboard: [
      [
        { text: '✅ Confirm Request', callback_data: `w:ok:${token}` },
        { text: '✖️ Cancel', callback_data: 'menu:withdraw' },
      ],
    ],
  };
}

function withdrawalHistoryKeyboard(pendingIds = []) {
  const rows = [];
  for (const id of pendingIds) {
    rows.push([{ text: `✖️ Cancel request #${id}`, callback_data: `w:creq:${id}` }]);
  }
  rows.push([
    { text: '⬅️ Back', callback_data: 'menu:withdraw' },
    { text: '🏠 Main Menu', callback_data: 'menu:main' },
  ]);
  return { inline_keyboard: rows };
}

function confirmCancelWithdrawalKeyboard(id) {
  return {
    inline_keyboard: [
      [
        { text: `✅ Yes, Cancel #${id}`, callback_data: `w:cok:${id}` },
        { text: '⬅️ Back', callback_data: 'w:history' },
      ],
    ],
  };
}

function helpMenuKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '🤖 How Does This Bot Work?', callback_data: 'help:how_it_works' }],
      [{ text: '🪙 How to Earn Coins?', callback_data: 'help:how_to_earn' }],
      [{ text: '👥 How to Refer Friends?', callback_data: 'help:how_to_refer' }],
      [{ text: '💸 How Does Lifetime Commission Work?', callback_data: 'help:commission' }],
      [{ text: '🏦 How to Withdraw Money?', callback_data: 'help:how_to_withdraw' }],
      [{ text: '📏 Minimum Withdrawal Requirements', callback_data: 'help:min_withdrawal' }],
      [{ text: '💬 Contact Support', callback_data: 'help:contact_support' }],
      [{ text: '🏠 Main Menu', callback_data: 'menu:main' }],
    ],
  };
}

function helpTopicKeyboard(supportUrl = '') {
  const rows = [];
  if (supportUrl) {
    rows.push([{ text: '💬 Message Support', url: supportUrl }]);
  }
  rows.push([
    { text: '⬅️ Back to Help', callback_data: 'menu:help' },
    { text: '🏠 Main Menu', callback_data: 'menu:main' },
  ]);
  return { inline_keyboard: rows };
}

module.exports = {
  joinChannelKeyboard,
  mainMenuKeyboard,
  referKeyboard,
  walletKeyboard,
  ratesKeyboard,
  cancelInputKeyboard,
  withdrawKeyboard,
  confirmWithdrawKeyboard,
  withdrawalHistoryKeyboard,
  confirmCancelWithdrawalKeyboard,
  helpMenuKeyboard,
  helpTopicKeyboard,
};
