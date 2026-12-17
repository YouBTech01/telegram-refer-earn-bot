'use strict';

const { initDb, closeDb } = require('../database/db');
const { resetPasswordCli } = require('../admin/auth');

const newPass = process.argv[2];
if (!newPass) {
  console.error('Usage: node scripts/reset-password.js "NewPassword123"');
  process.exit(1);
}

try {
  initDb();
  resetPasswordCli(newPass);
  console.log('Admin password has been reset successfully. All existing sessions were signed out.');
} catch (err) {
  console.error('Error:', err.message);
  process.exit(1);
} finally {
  closeDb();
}
