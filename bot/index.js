'use strict';

const fs = require('fs');
const path = require('path');
const { Telegraf } = require('telegraf');
const { DATA_DIR, ensureDataDir } = require('../database/db');
const { getSetting, saveSettings } = require('../services/settings');
const { registerBotHandlers, explainChannelError } = require('./handlers');

const LOCK_PATH = path.join(DATA_DIR, 'polling.lock');
const LOCK_STALE_MS = 35000;

class BotManager {
  constructor() {
    this.bot = null;
    this.status = 'not_connected'; // 'not_connected' | 'connected' | 'error'
    this.mode = 'polling';
    this.botUsername = '';
    this.lastError = null;
    this.channelOk = null;
    this.lastChannelError = null;
    this.retryCount = 0;
    this.retryTimer = null;
    this.lockHeartbeatTimer = null;
    this.hasPollingLock = false;
    this.stopping = false;
  }

  setChannelStatus(ok, error = null) {
    this.channelOk = ok;
    this.lastChannelError = error;
  }

  getStatus() {
    const token = getSetting('bot_token', '');
    const username = this.botUsername || getSetting('bot_username', '');
    const enabled = getSetting('bot_enabled', 'true') === 'true';
    return {
      status: !token ? 'not_connected' : this.status,
      mode: getSetting('bot_mode', 'polling'),
      enabled,
      bot_username: username,
      last_error: this.lastError,
      channel_ok: this.channelOk,
      channel_error: this.lastChannelError,
    };
  }

  acquirePollingLock() {
    ensureDataDir();
    const now = Date.now();
    try {
      if (fs.existsSync(LOCK_PATH)) {
        const raw = fs.readFileSync(LOCK_PATH, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed.pid !== process.pid && now - Number(parsed.updatedAt || 0) < LOCK_STALE_MS) {
          return false;
        }
      }
      fs.writeFileSync(
        LOCK_PATH,
        JSON.stringify({ pid: process.pid, updatedAt: now }),
        'utf8'
      );
      this.hasPollingLock = true;
      if (this.lockHeartbeatTimer) clearInterval(this.lockHeartbeatTimer);
      this.lockHeartbeatTimer = setInterval(() => {
        if (!this.hasPollingLock) return;
        try {
          fs.writeFileSync(
            LOCK_PATH,
            JSON.stringify({ pid: process.pid, updatedAt: Date.now() }),
            'utf8'
          );
        } catch (_) {
          // ignore
        }
      }, 10000);
      if (this.lockHeartbeatTimer.unref) this.lockHeartbeatTimer.unref();
      return true;
    } catch (_) {
      return false;
    }
  }

  releasePollingLock() {
    if (this.lockHeartbeatTimer) {
      clearInterval(this.lockHeartbeatTimer);
      this.lockHeartbeatTimer = null;
    }
    if (this.hasPollingLock) {
      this.hasPollingLock = false;
      try {
        if (fs.existsSync(LOCK_PATH)) {
          const parsed = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));
          if (parsed.pid === process.pid) {
            fs.unlinkSync(LOCK_PATH);
          }
        }
      } catch (_) {
        // ignore
      }
    }
  }

  clearRetryTimer() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  scheduleRetry() {
    if (this.stopping) return;
    this.clearRetryTimer();
    const delayMs = Math.min(5000 * Math.pow(2, this.retryCount), 5 * 60 * 1000);
    this.retryCount++;
    this.retryTimer = setTimeout(() => {
      this.startIfConfigured().catch(() => {});
    }, delayMs);
    if (this.retryTimer.unref) this.retryTimer.unref();
  }

  async stop() {
    this.stopping = true;
    this.clearRetryTimer();
    this.releasePollingLock();

    if (this.bot) {
      try {
        this.bot.stop('SIGTERM');
      } catch (_) {
        // ignore if not polling
      }
      this.bot = null;
    }
    this.status = 'not_connected';
    this.stopping = false;
  }

  async startIfConfigured() {
    this.clearRetryTimer();
    const token = getSetting('bot_token', '').trim();
    if (!token) {
      await this.stop();
      this.status = 'not_connected';
      this.lastError = null;
      return;
    }

    const mode = getSetting('bot_mode', 'polling');
    const webhookUrl = getSetting('webhook_url', '').trim();
    const webhookSecret = getSetting('webhook_secret', '').trim();

    await this.stop();

    const bot = new Telegraf(token);
    bot.catch((err) => {
      this.lastError = err?.message || 'Bot runtime error';
    });

    registerBotHandlers(bot, this);

    try {
      const me = await bot.telegram.getMe();
      this.botUsername = me.username || '';
      if (this.botUsername && getSetting('bot_username', '') !== this.botUsername) {
        saveSettings({ bot_username: this.botUsername });
      }

      this.bot = bot;
      this.mode = mode;

      if (mode === 'webhook') {
        if (!webhookUrl) {
          throw new Error('Webhook URL is not configured.');
        }
        const fullWebhookUrl = `${webhookUrl.replace(/\/+$/, '')}/telegram/webhook`;
        await bot.telegram.setWebhook(fullWebhookUrl, {
          secret_token: webhookSecret || undefined,
          drop_pending_updates: false,
        });
        this.status = 'connected';
        this.lastError = null;
        this.retryCount = 0;
      } else {
        // Remove any previous webhook before starting polling
        await bot.telegram.deleteWebhook({ drop_pending_updates: false }).catch(() => {});
        const gotLock = this.acquirePollingLock();
        if (!gotLock) {
          // Another worker holds the polling lock
          this.status = 'connected';
          this.lastError = null;
          this.retryCount = 0;
          return;
        }
        // Start polling without awaiting (Telegraf launch() resolves only on stop in some versions, or after init)
        bot.launch({ dropPendingUpdates: false }).catch((err) => {
          const code = err?.response?.error_code;
          this.status = 'error';
          this.lastError = err?.response?.description || err?.message || 'Polling failed';
          this.releasePollingLock();
          if (code !== 401) {
            this.scheduleRetry();
          }
        });
        this.status = 'connected';
        this.lastError = null;
        this.retryCount = 0;
      }
    } catch (err) {
      const code = err?.response?.error_code;
      this.bot = null;
      this.status = 'error';
      this.lastError =
        code === 401
          ? 'Invalid bot token (401 Unauthorized).'
          : err?.response?.description || err?.message || 'Failed to connect to Telegram.';
      this.releasePollingLock();
      if (code !== 401) {
        this.scheduleRetry();
      }
    }
  }

  async restart() {
    await this.startIfConfigured();
  }

  async handleWebhookUpdate(req, res) {
    const expectedSecret = getSetting('webhook_secret', '');
    const gotSecret = req.get('X-Telegram-Bot-Api-Secret-Token') || '';
    if (expectedSecret && gotSecret !== expectedSecret) {
      return res.status(403).send('Forbidden');
    }
    if (!this.bot) {
      await this.startIfConfigured();
    }
    if (!this.bot) {
      return res.status(503).send('Bot not configured');
    }
    try {
      await this.bot.handleUpdate(req.body);
      return res.status(200).send('OK');
    } catch (err) {
      this.lastError = err?.message || 'Webhook update error';
      return res.status(200).send('OK');
    }
  }

  async testConnection({ tokenOverride = '', channelOverride = '' } = {}) {
    const token = (tokenOverride || getSetting('bot_token', '')).trim();
    if (!token) {
      return {
        tokenOk: false,
        tokenMessage: 'No bot token configured.',
        channelOk: false,
        channelMessage: 'Configure a bot token first.',
      };
    }

    const tempBot = new Telegraf(token);
    let me = null;
    try {
      me = await tempBot.telegram.getMe();
    } catch (err) {
      const code = err?.response?.error_code;
      return {
        tokenOk: false,
        tokenMessage:
          code === 401
            ? 'Invalid bot token (401 Unauthorized).'
            : err?.response?.description || err?.message || 'Could not reach Telegram.',
        channelOk: false,
        channelMessage: 'Fix the bot token first.',
      };
    }

    const tokenMessage = `Connected as @${me.username}`;
    const channelId = (channelOverride || getSetting('channel_username', '')).trim();
    if (!channelId) {
      return {
        tokenOk: true,
        botUsername: me.username,
        tokenMessage,
        channelOk: false,
        channelMessage: 'No channel configured yet.',
      };
    }

    try {
      const member = await tempBot.telegram.getChatMember(channelId, me.id);
      const isAdmin = member?.status === 'administrator' || member?.status === 'creator';
      if (isAdmin) {
        this.setChannelStatus(true, null);
        return {
          tokenOk: true,
          botUsername: me.username,
          tokenMessage,
          channelOk: true,
          channelMessage: `Channel ${channelId}: bot is admin ✓`,
        };
      }
      const msg = `Bot is in ${channelId} but is NOT an administrator. Go to Channel → Administrators → Add Admin → choose @${me.username} → Save.`;
      this.setChannelStatus(false, msg);
      return {
        tokenOk: true,
        botUsername: me.username,
        tokenMessage,
        channelOk: false,
        channelMessage: msg,
      };
    } catch (err) {
      const msg = explainChannelError(err);
      this.setChannelStatus(false, msg);
      return {
        tokenOk: true,
        botUsername: me.username,
        tokenMessage,
        channelOk: false,
        channelMessage: msg,
      };
    }
  }
}

module.exports = { BotManager };
