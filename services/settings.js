'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getDb, runImmediate } = require('../database/db');
const { encryptSecret, decryptSecret, maskToken } = require('./secrets');
const { coinsToUnits, formatCoins, unitsToPaise, formatInr, calculateCommissionUnits } = require('./money');

const DEFAULTS_PATH = path.join(__dirname, '..', 'config', 'defaults.json');
const SECRET_KEYS = new Set(['bot_token', 'webhook_secret']);

let defaultsCache = null;
let settingsCache = null;

function getDefaults() {
  if (!defaultsCache) {
    defaultsCache = JSON.parse(fs.readFileSync(DEFAULTS_PATH, 'utf8'));
  }
  return defaultsCache;
}

function seedDefaults() {
  const db = getDb();
  const defaults = getDefaults();
  const now = Date.now();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO bot_settings (key, value, is_secret, updated_at) VALUES (?, ?, ?, ?)`
  );

  runImmediate(() => {
    for (const [k, v] of Object.entries(defaults.settings)) {
      const isSecret = SECRET_KEYS.has(k) ? 1 : 0;
      let val = String(v);
      if (k === 'webhook_secret' && !val) {
        val = encryptSecret(crypto.randomBytes(24).toString('hex'));
      } else if (isSecret && val) {
        val = encryptSecret(val);
      }
      insert.run(k, val, isSecret, now);
    }
    for (const [k, v] of Object.entries(defaults.texts)) {
      insert.run(k, String(v), 0, now);
    }
  });
  invalidateSettingsCache();
}

function loadCache() {
  const db = getDb();
  const rows = db.prepare(`SELECT key, value, is_secret FROM bot_settings`).all();
  const map = {};
  for (const row of rows) {
    if (row.is_secret) {
      map[row.key] = decryptSecret(row.value);
    } else {
      map[row.key] = row.value;
    }
  }
  // Ensure webhook_secret exists
  if (!map.webhook_secret) {
    const secret = crypto.randomBytes(24).toString('hex');
    db.prepare(
      `INSERT OR REPLACE INTO bot_settings (key, value, is_secret, updated_at) VALUES (?, ?, 1, ?)`
    ).run('webhook_secret', encryptSecret(secret), Date.now());
    map.webhook_secret = secret;
  }
  settingsCache = map;
  return settingsCache;
}

function invalidateSettingsCache() {
  settingsCache = null;
}

function getAllRawSettings() {
  if (!settingsCache) {
    return loadCache();
  }
  return settingsCache;
}

function getSetting(key, fallback = '') {
  const all = getAllRawSettings();
  return all[key] !== undefined ? all[key] : fallback;
}

function getNumericSetting(key, fallback = 0) {
  const val = Number(getSetting(key, fallback));
  return Number.isFinite(val) ? val : fallback;
}

function getBoolSetting(key, fallback = false) {
  const val = getSetting(key, fallback ? 'true' : 'false');
  return val === 'true' || val === '1';
}

function parseChannelLink(rawLink, manualChannelId = '') {
  const input = String(rawLink || '').trim();
  const manualId = String(manualChannelId || '').trim();

  if (!input && !manualId) {
    return { channel_username: '', channel_invite_url: '' };
  }

  // Private invite link: https://t.me/+... or t.me/+... or joinchat
  const privateMatch = input.match(/^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(\+[A-Za-z0-9_-]+|joinchat\/[A-Za-z0-9_-]+)\/?$/i);
  if (privateMatch) {
    const inviteUrl = `https://t.me/${privateMatch[1]}`;
    if (manualId && !/^-100\d{5,}$/.test(manualId)) {
      throw new Error('Private channel ID must start with -100 followed by digits.');
    }
    return {
      channel_username: manualId || '',
      channel_invite_url: inviteUrl,
    };
  }

  // Public link: https://t.me/name, t.me/name, @name, or name
  const publicMatch = input.match(/^(?:(?:https?:\/\/)?(?:t\.me|telegram\.me)\/|@)?([A-Za-z][A-Za-z0-9_]{3,31})\/?$/i);
  if (publicMatch) {
    const uname = publicMatch[1];
    return {
      channel_username: `@${uname}`,
      channel_invite_url: `https://t.me/${uname}`,
    };
  }

  // If user directly pasted -100... as channel link without invite URL
  if (/^-100\d{5,}$/.test(input)) {
    return {
      channel_username: input,
      channel_invite_url: '',
    };
  }

  throw new Error('Invalid channel link. Use @channel, https://t.me/channel, or a private invite link https://t.me/+...');
}

function normalizeSupportContact(raw) {
  const val = String(raw || '').trim();
  if (!val) return '';
  if (/^https?:\/\//i.test(val)) return val;
  if (/^(?:t\.me|telegram\.me)\//i.test(val)) return `https://${val}`;
  const cleaned = val.startsWith('@') ? val : `@${val}`;
  if (!/^@[A-Za-z][A-Za-z0-9_]{3,31}$/.test(cleaned)) {
    throw new Error('Support contact must be a @username or https:// URL.');
  }
  return cleaned;
}

function getSupportUrl(supportContact) {
  const val = String(supportContact || '').trim();
  if (!val) return '';
  if (/^https?:\/\//i.test(val)) return val;
  if (val.startsWith('@')) return `https://t.me/${val.slice(1)}`;
  return `https://t.me/${val}`;
}

function validateAndNormalizeSettings(payload) {
  const current = getAllRawSettings();
  const updates = {};

  if (payload.bot_token !== undefined) {
    const tok = String(payload.bot_token).trim();
    if (tok !== '') {
      if (!/^\d{6,15}:[A-Za-z0-9_-]{35,}$/.test(tok)) {
        throw new Error('Invalid bot token format. Expected digits:35+ characters.');
      }
      updates.bot_token = tok;
    }
  }

  if (payload.bot_username !== undefined) {
    const uname = String(payload.bot_username).trim().replace(/^@/, '');
    if (uname && !/^[A-Za-z][A-Za-z0-9_]{2,31}$/.test(uname)) {
      throw new Error('Invalid bot username.');
    }
    updates.bot_username = uname;
  }

  if (payload.bot_enabled !== undefined) {
    updates.bot_enabled = payload.bot_enabled === true || payload.bot_enabled === 'true' ? 'true' : 'false';
  }

  if (payload.bot_mode !== undefined) {
    const mode = String(payload.bot_mode).trim().toLowerCase();
    if (mode !== 'polling' && mode !== 'webhook') {
      throw new Error('Connection mode must be polling or webhook.');
    }
    updates.bot_mode = mode;
  }

  if (payload.webhook_url !== undefined) {
    const url = String(payload.webhook_url).trim().replace(/\/+$/, '');
    if (url && !/^https:\/\/.+/i.test(url)) {
      throw new Error('Webhook public URL must start with https://');
    }
    updates.webhook_url = url;
  }

  const effectiveMode = updates.bot_mode ?? current.bot_mode;
  const effectiveWebhookUrl = updates.webhook_url ?? current.webhook_url;
  if (effectiveMode === 'webhook' && !effectiveWebhookUrl) {
    throw new Error('Webhook public URL is required when using webhook mode.');
  }

  if (payload.channel_link !== undefined || payload.channel_id !== undefined) {
    const link = payload.channel_link !== undefined ? payload.channel_link : (current.channel_invite_url || current.channel_username);
    const cid = payload.channel_id !== undefined ? payload.channel_id : (current.channel_username && current.channel_username.startsWith('-100') ? current.channel_username : '');
    const parsed = parseChannelLink(link, cid);
    updates.channel_username = parsed.channel_username;
    updates.channel_invite_url = parsed.channel_invite_url;
  }

  if (payload.support_username !== undefined) {
    updates.support_username = normalizeSupportContact(payload.support_username);
  }

  if (payload.referral_reward !== undefined) {
    const n = Number(payload.referral_reward);
    if (!Number.isFinite(n) || n < 0 || n > 1000000) {
      throw new Error('Referral reward must be between 0 and 1,000,000.');
    }
    if (Math.round(n * 10000) !== Number((n * 10000).toFixed(6))) {
      throw new Error('Referral reward supports up to 4 decimal places.');
    }
    updates.referral_reward = String(Number(n.toFixed(4)));
  }

  if (payload.commission_percent !== undefined) {
    const n = Number(payload.commission_percent);
    if (!Number.isFinite(n) || n < 0 || n > 100) {
      throw new Error('Lifetime commission % must be between 0 and 100.');
    }
    updates.commission_percent = String(Number(n.toFixed(2)));
  }

  if (payload.coins_per_rupee !== undefined) {
    const n = Number(payload.coins_per_rupee);
    if (!Number.isFinite(n) || n <= 0 || n > 1000000) {
      throw new Error('Coins per rupee must be greater than 0.');
    }
    updates.coins_per_rupee = String(Number(n.toFixed(4)));
  }

  const nextMin =
    payload.min_withdrawal !== undefined
      ? Number(payload.min_withdrawal)
      : Number(current.min_withdrawal || 25);
  const nextMax =
    payload.max_withdrawal !== undefined
      ? Number(payload.max_withdrawal)
      : Number(current.max_withdrawal || 1000);

  if (payload.min_withdrawal !== undefined) {
    if (!Number.isInteger(nextMin) || nextMin < 1) {
      throw new Error('Minimum withdrawal (₹) must be a whole number >= 1.');
    }
    updates.min_withdrawal = String(nextMin);
  }

  if (payload.max_withdrawal !== undefined || payload.min_withdrawal !== undefined) {
    if (!Number.isInteger(nextMax) || nextMax < nextMin) {
      throw new Error('Maximum withdrawal (₹) must be a whole number >= minimum withdrawal.');
    }
    if (payload.max_withdrawal !== undefined) {
      updates.max_withdrawal = String(nextMax);
    }
  }

  if (payload.membership_recheck_minutes !== undefined) {
    const n = Number(payload.membership_recheck_minutes);
    if (!Number.isInteger(n) || n < 0 || n > 1440) {
      throw new Error('Membership recheck interval must be between 0 and 1440 minutes.');
    }
    updates.membership_recheck_minutes = String(n);
  }

  if (payload.suspicious_burst_per_hour !== undefined) {
    const n = Number(payload.suspicious_burst_per_hour);
    if (!Number.isInteger(n) || n < 1 || n > 100000) {
      throw new Error('Suspicious referrals per hour threshold must be between 1 and 100,000.');
    }
    updates.suspicious_burst_per_hour = String(n);
  }

  return updates;
}

function saveSettings(updates) {
  const db = getDb();
  const now = Date.now();
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO bot_settings (key, value, is_secret, updated_at) VALUES (?, ?, ?, ?)`
  );

  runImmediate(() => {
    for (const [k, v] of Object.entries(updates)) {
      const isSecret = SECRET_KEYS.has(k) ? 1 : 0;
      const stored = isSecret ? encryptSecret(v) : String(v);
      stmt.run(k, stored, isSecret, now);
    }
  });

  invalidateSettingsCache();
}

function getSafeSettingsForClient() {
  const raw = getAllRawSettings();
  const token = raw.bot_token || '';
  return {
    has_bot_token: Boolean(token),
    bot_token_hint: token ? maskToken(token) : '',
    bot_username: raw.bot_username || '',
    bot_enabled: raw.bot_enabled === 'true',
    bot_mode: raw.bot_mode || 'polling',
    webhook_url: raw.webhook_url || '',
    channel_username: raw.channel_username || '',
    channel_invite_url: raw.channel_invite_url || '',
    channel_link: raw.channel_invite_url || raw.channel_username || '',
    channel_id: raw.channel_username && raw.channel_username.startsWith('-100') ? raw.channel_username : '',
    support_username: raw.support_username || '',
    referral_reward: Number(raw.referral_reward ?? 25),
    commission_percent: Number(raw.commission_percent ?? 10),
    coins_per_rupee: Number(raw.coins_per_rupee ?? 100),
    min_withdrawal: Number(raw.min_withdrawal ?? 25),
    max_withdrawal: Number(raw.max_withdrawal ?? 1000),
    membership_recheck_minutes: Number(raw.membership_recheck_minutes ?? 10),
    suspicious_burst_per_hour: Number(raw.suspicious_burst_per_hour ?? 15),
  };
}

function getAllTexts() {
  const defaults = getDefaults().texts;
  const raw = getAllRawSettings();
  const result = {};
  for (const key of Object.keys(defaults)) {
    result[key] = raw[key] !== undefined ? raw[key] : defaults[key];
  }
  return result;
}

function saveTexts(payload) {
  const defaults = getDefaults().texts;
  const updates = {};
  for (const [k, v] of Object.entries(payload)) {
    if (!Object.prototype.hasOwnProperty.call(defaults, k)) {
      continue;
    }
    const text = String(v ?? '').trim();
    if (!text) {
      throw new Error(`Text field "${k}" cannot be empty.`);
    }
    if (text.length > 3500) {
      throw new Error(`Text field "${k}" exceeds 3,500 characters.`);
    }
    updates[k] = text;
  }
  if (Object.keys(updates).length > 0) {
    saveSettings(updates);
  }
  return getAllTexts();
}

function resetTextToDefault(key) {
  const defaults = getDefaults().texts;
  if (!Object.prototype.hasOwnProperty.call(defaults, key)) {
    throw new Error('Unknown text key');
  }
  saveSettings({ [key]: defaults[key] });
  return defaults[key];
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderTemplate(key, extraVars = {}) {
  const texts = getAllTexts();
  const raw = getAllRawSettings();
  let template = texts[key] || '';

  const reward = Number(raw.referral_reward ?? 25);
  const commission = Number(raw.commission_percent ?? 10);
  const coinsPerRupee = Number(raw.coins_per_rupee ?? 100);
  const minWithdrawal = Number(raw.min_withdrawal ?? 25);
  const maxWithdrawal = Number(raw.max_withdrawal ?? 1000);

  const rewardUnits = coinsToUnits(reward);
  const rewardInr = formatInr(unitsToPaise(rewardUnits, coinsPerRupee));
  const exampleCommUnits = calculateCommissionUnits(rewardUnits, commission);
  const minWithdrawalCoins = formatCoins(coinsToUnits(minWithdrawal * coinsPerRupee));

  const channelDisplay = raw.channel_username && !raw.channel_username.startsWith('-100')
    ? raw.channel_username
    : raw.channel_invite_url || 'our channel';

  const vars = {
    first_name: 'Friend',
    reward: formatCoins(rewardUnits),
    reward_inr: rewardInr,
    commission: String(commission),
    example_commission: formatCoins(exampleCommUnits),
    min_withdrawal: String(minWithdrawal),
    min_withdrawal_coins: minWithdrawalCoins,
    max_withdrawal: String(maxWithdrawal),
    coins_per_rupee: String(coinsPerRupee),
    support: raw.support_username || 'Support',
    bot_username: raw.bot_username ? `@${raw.bot_username}` : 'this bot',
    channel: channelDisplay,
    ...extraVars,
  };

  for (const [k, v] of Object.entries(vars)) {
    const safeVal = k === 'first_name' ? escapeHtml(v) : String(v);
    template = template.split(`{${k}}`).join(safeVal);
  }
  return template;
}

module.exports = {
  getDefaults,
  seedDefaults,
  invalidateSettingsCache,
  getAllRawSettings,
  getSetting,
  getNumericSetting,
  getBoolSetting,
  parseChannelLink,
  getSupportUrl,
  validateAndNormalizeSettings,
  saveSettings,
  getSafeSettingsForClient,
  getAllTexts,
  saveTexts,
  resetTextToDefault,
  renderTemplate,
  escapeHtml,
};
