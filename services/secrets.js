'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DATA_DIR, ensureDataDir } = require('../database/db');

const SECRET_KEY_PATH = path.join(DATA_DIR, 'secret.key');
const SESSION_KEY_PATH = path.join(DATA_DIR, 'session.key');

let cachedMasterKey = null;
let cachedSessionKey = null;

function getOrCreateKey(filePath, byteLength) {
  ensureDataDir();
  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    const buf = Buffer.from(raw, 'hex');
    if (buf.length === byteLength) {
      return buf;
    }
  }
  const key = crypto.randomBytes(byteLength);
  fs.writeFileSync(filePath, key.toString('hex'), { encoding: 'utf8', mode: 0o600 });
  return key;
}

function getMasterKey() {
  if (!cachedMasterKey) {
    cachedMasterKey = getOrCreateKey(SECRET_KEY_PATH, 32);
  }
  return cachedMasterKey;
}

function getSessionSecret() {
  if (!cachedSessionKey) {
    cachedSessionKey = getOrCreateKey(SESSION_KEY_PATH, 32).toString('hex');
  }
  return cachedSessionKey;
}

function encryptSecret(plaintext) {
  if (plaintext === null || plaintext === undefined || plaintext === '') {
    return '';
  }
  const key = getMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptSecret(ciphertext) {
  if (!ciphertext || typeof ciphertext !== 'string') {
    return '';
  }
  const parts = ciphertext.split(':');
  if (parts.length !== 3) {
    return '';
  }
  try {
    const key = getMasterKey();
    const iv = Buffer.from(parts[0], 'hex');
    const tag = Buffer.from(parts[1], 'hex');
    const encrypted = Buffer.from(parts[2], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    return decrypted.toString('utf8');
  } catch (_) {
    return '';
  }
}

function maskToken(token) {
  if (!token || typeof token !== 'string') {
    return '';
  }
  const idx = token.indexOf(':');
  if (idx === -1 || token.length < 10) {
    return '••••';
  }
  const prefix = token.slice(0, idx + 1);
  const suffix = token.slice(-4);
  return `${prefix}••••${suffix}`;
}

module.exports = {
  encryptSecret,
  decryptSecret,
  getSessionSecret,
  maskToken,
};
