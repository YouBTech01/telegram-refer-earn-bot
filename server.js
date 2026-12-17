'use strict';

const path = require('path');
const express = require('express');
const { initDb, closeDb } = require('./database/db');
const { seedDefaults } = require('./services/settings');
const {
  ensureAdminExists,
  createSessionMiddleware,
  cleanupExpiredSessions,
} = require('./admin/auth');
const { createAdminRouter } = require('./admin/routes');
const { BotManager } = require('./bot/index');
const { runAutoBackupIfNeeded } = require('./services/backup');

// 1. Initialize database, defaults, and initial admin
initDb();
seedDefaults();
ensureAdminExists();

const botManager = new BotManager();
const app = express();

app.set('trust proxy', 1);
app.disable('x-powered-by');

// 2. Strict security headers (no inline scripts/styles, anti-framing)
app.use((req, res, next) => {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'"
  );
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

app.use(express.json({ limit: '5mb' }));
app.use(createSessionMiddleware());

// 3. Health check & Telegram webhook
app.get('/healthz', (req, res) => {
  res.json({
    ok: true,
    uptime_sec: Math.floor(process.uptime()),
    bot: botManager.getStatus(),
  });
});

app.post('/telegram/webhook', (req, res) => {
  botManager.handleWebhookUpdate(req, res);
});

// 4. Admin API & static panel
app.use('/api', createAdminRouter(botManager));
app.use(express.static(path.join(__dirname, 'public')));

app.get(/.*/, (req, res, next) => {
  if (req.path.startsWith('/api/') || req.path === '/healthz' || req.path === '/telegram/webhook') {
    return next();
  }
  return res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// 5. Hourly maintenance: session cleanup & auto-backup
const maintenanceTimer = setInterval(() => {
  cleanupExpiredSessions();
  runAutoBackupIfNeeded().catch(() => {});
}, 60 * 60 * 1000);
if (maintenanceTimer.unref) maintenanceTimer.unref();

// Run initial auto-backup check shortly after startup
setTimeout(() => {
  runAutoBackupIfNeeded().catch(() => {});
}, 5000).unref();

// 6. Start server and bot
const PORT = Number(process.env.PORT) || 3000;
const server = app.listen(PORT, () => {
  console.log(`Admin panel & server listening on port ${PORT}`);
  botManager.startIfConfigured().catch((err) => {
    console.error('Bot startup error:', err.message);
  });
});

// 7. Graceful shutdown
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down gracefully...`);

  const forceTimer = setTimeout(() => {
    console.error('Forced exit after 10s shutdown timeout.');
    process.exit(1);
  }, 10000);
  if (forceTimer.unref) forceTimer.unref();

  clearInterval(maintenanceTimer);

  await new Promise((resolve) => {
    server.close(() => resolve());
  });

  await botManager.stop();
  closeDb();
  clearTimeout(forceTimer);
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
