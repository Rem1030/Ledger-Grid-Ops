import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import 'dotenv/config';
import express from 'express';
import * as XLSX from 'xlsx';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const IS_VERCEL = Boolean(process.env.VERCEL || process.env.VERCEL_ENV || process.env.NOW_REGION);
const BUNDLED_DB_PATH = path.join(__dirname, 'reports.db');
const DB_PATH =
  String(process.env.SQLITE_DB_PATH || '').trim() ||
  (IS_VERCEL ? '/tmp/reports.db' : BUNDLED_DB_PATH);
const TEMPLATES_DIR = path.join(__dirname, 'templates');
const STATIC_DIR = path.join(__dirname, 'static');

const IDLE_TIMEOUT_SECONDS = 30 * 60;
const MAX_SESSION_SECONDS = 8 * 3600;
const SINGLE_USER_NAME = 'Owner';
const SINGLE_USER_PASSWORD_HASH =
  'pbkdf2:sha256:600000$2db57ef09f6c301d$33c26e05f813fd95b3923a7fa838bc4fde1eb002d886f8cb08986ec427a18b2a';

const SESSION_SECRET =
  process.env.FLASK_SECRET_KEY && process.env.FLASK_SECRET_KEY.length >= 32
    ? process.env.FLASK_SECRET_KEY
    : crypto.randomBytes(48).toString('base64url');
const AUTH_EPOCH = String(process.env.AUTH_EPOCH || '1').trim() || '1';
const SERVER_BOOT_ID = crypto
  .createHmac('sha256', SESSION_SECRET)
  .update(`boot:${AUTH_EPOCH}`)
  .digest('base64url')
  .slice(0, 16);
const COOKIE_NAME = 'lg_session';

const BLANK_TOKEN = '__BLANK__';
const MAX_FILTER_COLS = 12;
const MAX_FILTER_VALUES = 500;
const PREFERRED_SHEET_NAMES = new Set(['raw data', 'raw_data', 'data', 'notifications']);

const CATEGORY_DEFINITIONS = {
  step1_sla_timing: '1. Area, Status & SLA Timing (Col A–I)',
  step2_work_priority: '2. Work Center, Coding & Priority (Col J–O)',
  step3_notif_details: '3. Notification Dates & Details (Col P–S)',
  step4_equip_personnel: '4. Equipment, Status & Personnel (Col T–AA)',
  step5_ageing_summary: '5. Lead Time, SLA Ageing & Summary (Col AB–AN)',
};

const DEFAULT_GRAPH_CONFIG = {
  fontFamily: 'Roboto',
  fontSize: 13,
  fontWeight: '500',
  textColor: 'auto',
  lineWidth: 3,
  showDataLabels: false,
  showGrid: true,
  legendPosition: 'top',
  chartColors: {
    intake: '#4f46e5',
    closed: '#06b6d4',
    onTime: '#059669',
    overdue: '#dc2626',
    open: '#d97706',
    compliance: '#7c3aed',
  },
  customTitles: {
    monthlyLine: 'Intake & Closure Trend',
    workCtrBar: 'Work Center SLA Split',
    weeklyVolume: 'Weekly & Daily Operations Volume',
    slaCompliance: 'SLA Compliance Rate %',
    companyBreakdown: 'Company / Work Center Brand Breakdown',
  },
  chartTypes: {
    monthlyLine: 'line',
    weeklyVolume: 'bar',
    companyBreakdown: 'bar',
  },
  customCharts: [],
};

let db;
function getDb() {
  if (!db) {
    fs.mkdirSync(path.dirname(path.resolve(DB_PATH)), { recursive: true });
    if (IS_VERCEL && DB_PATH.startsWith('/tmp/') && !fs.existsSync(DB_PATH) && fs.existsSync(BUNDLED_DB_PATH)) {
      try {
        fs.copyFileSync(BUNDLED_DB_PATH, DB_PATH);
        fs.chmodSync(DB_PATH, 0o600);
      } catch {
        // ignore copy race if another worker created /tmp/reports.db concurrently
      }
    }
    db = new DatabaseSync(DB_PATH);
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS revoked_sessions (
        sid TEXT PRIMARY KEY,
        revoked_at REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS report_batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_name TEXT NOT NULL,
        sheet_name TEXT NOT NULL,
        uploaded_at TEXT NOT NULL,
        row_count INTEGER NOT NULL,
        column_count INTEGER NOT NULL,
        columns_json TEXT NOT NULL,
        rows_json TEXT NOT NULL,
        rows_blob BLOB,
        is_confirmed INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS user_profile (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        full_name TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT '',
        department TEXT NOT NULL DEFAULT '',
        employee_id TEXT NOT NULL DEFAULT '',
        email TEXT NOT NULL DEFAULT '',
        phone TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        photo_data_url TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS personal_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        data_url TEXT NOT NULL,
        uploaded_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS music_tracks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        video_id TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        channel TEXT NOT NULL DEFAULT '',
        duration TEXT NOT NULL DEFAULT '',
        thumbnail_url TEXT NOT NULL DEFAULT '',
        added_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS graph_preferences (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        config_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE IF NOT EXISTS company_colors (
        id TEXT PRIMARY KEY,
        company TEXT NOT NULL,
        color TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        icon TEXT NOT NULL DEFAULT 'building',
        icon_data_url TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS saved_graph_reports (
        id TEXT PRIMARY KEY,
        batch_id INTEGER NOT NULL DEFAULT 0,
        batch_name TEXT NOT NULL,
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        config_json TEXT NOT NULL,
        summary_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS custom_charts (
        id TEXT PRIMARY KEY,
        chart_type TEXT NOT NULL DEFAULT 'bar',
        report_name TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        variables_json TEXT NOT NULL DEFAULT '[]',
        entries_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS batch_filter_states (
        batch_id INTEGER PRIMARY KEY,
        state_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS saved_filter_presets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        batch_id INTEGER NOT NULL DEFAULT 0,
        state_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }
  return db;
}

// ---- Password verification & session cookie helpers ----
function verifyPbkdf2Hash(storedHash, password) {
  if (typeof password !== 'string' || !storedHash) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3) return false;
  const [method, salt, hexDigest] = parts;
  const methodParts = method.split(':');
  if (methodParts.length !== 3 || methodParts[0] !== 'pbkdf2') return false;
  const alg = methodParts[1];
  const iters = Number(methodParts[2]);
  if (!Number.isFinite(iters) || iters < 1000) return false;
  const expected = Buffer.from(hexDigest, 'hex');
  const derived = crypto.pbkdf2Sync(password, salt, iters, expected.length, alg);
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

function signSession(payload) {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const data = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    return JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      out[k] = decodeURIComponent(v);
    }
  }
  return out;
}

function isRequestHttps(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return req.secure || proto === 'https';
}

function setSessionCookie(req, res, payload) {
  const val = encodeURIComponent(signSession(payload));
  const attrs = [`${COOKIE_NAME}=${val}`, 'Path=/', 'HttpOnly'];
  if (isRequestHttps(req)) {
    attrs.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function clearSessionCookie(req, res) {
  const attrs = [`${COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'Max-Age=0'];
  if (isRequestHttps(req)) {
    attrs.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function currentUser(req, res) {
  const cookies = parseCookies(req);
  const sess = verifySessionToken(cookies[COOKIE_NAME]);
  if (!sess || !sess.uid || !sess.loginAt || !sess.lastSeen || !sess.sid || sess.boot !== SERVER_BOOT_ID) {
    return null;
  }
  const now = Date.now() / 1000;
  if (now - sess.loginAt > MAX_SESSION_SECONDS || now - sess.lastSeen > IDLE_TIMEOUT_SECONDS) {
    if (res) clearSessionCookie(req, res);
    return null;
  }
  const rev = getDb().prepare('SELECT 1 FROM revoked_sessions WHERE sid = ?').get(sess.sid);
  if (rev) {
    if (res) clearSessionCookie(req, res);
    return null;
  }
  sess.lastSeen = now;
  if (res) setSessionCookie(req, res, sess);
  return { username: sess.username || SINGLE_USER_NAME, sid: sess.sid };
}

// ---- Brute-force throttling ----
const FAILS = new Map();
const IP_MAX_FAILS = 15;
const IP_WINDOW = 15 * 60;
const USER_FREE_FAILS = 5;
const USER_MAX_LOCK = 15 * 60;

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
}

function throttleWait(username, ip) {
  const now = Date.now() / 1000;
  let wait = 0;
  const ipRec = FAILS.get(`ip:${ip}`);
  if (ipRec && now - ipRec.last <= IP_WINDOW && ipRec.count >= IP_MAX_FAILS) {
    wait = Math.max(wait, Math.floor(IP_WINDOW - (now - ipRec.last)));
  }
  if (username) {
    const uRec = FAILS.get(`user:${username}`);
    if (uRec && uRec.lockedUntil > now) {
      wait = Math.max(wait, Math.floor(uRec.lockedUntil - now) + 1);
    }
  }
  return wait;
}

function recordLoginFailure(username, ip) {
  const now = Date.now() / 1000;
  const rec = FAILS.get(`ip:${ip}`) || { count: 0, last: now, lockedUntil: 0 };
  if (now - rec.last > IP_WINDOW) rec.count = 0;
  rec.count += 1;
  rec.last = now;
  FAILS.set(`ip:${ip}`, rec);
  if (username) {
    const u = FAILS.get(`user:${username}`) || { count: 0, last: now, lockedUntil: 0 };
    if (now - u.last > IP_WINDOW) u.count = 0;
    u.count += 1;
    u.last = now;
    if (u.count > USER_FREE_FAILS) {
      u.lockedUntil = now + Math.min(USER_MAX_LOCK, 30 * 2 ** (u.count - USER_FREE_FAILS - 1));
    }
    FAILS.set(`user:${username}`, u);
  }
}

function clearLoginFailures(username) {
  FAILS.delete(`user:${username}`);
}

const TRUSTED_HOST_SUFFIXES = [
  '.run.app',
  '.aistudio.google.com',
  '.googleusercontent.com',
  '.usercontent.goog',
  '.web.app',
  '.firebaseapp.com',
  '.vercel.app',
];
const HOST_HEADER_RE = /^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::\d{1,5})?$/;

function extractHostname(hostValue) {
  const raw = String(hostValue || '').trim();
  if (!raw || raw.length > 255 || /[\s@/\\;?#\x00]/.test(raw)) return null;
  if (!HOST_HEADER_RE.test(raw)) return null;
  if (raw.startsWith('[')) {
    const endIdx = raw.indexOf(']');
    if (endIdx === -1) return null;
    return raw.slice(1, endIdx).toLowerCase();
  }
  const idx = raw.lastIndexOf(':');
  return (idx > -1 ? raw.slice(0, idx) : raw).toLowerCase();
}

function isTrustedHost(hostValue) {
  const hostname = extractHostname(hostValue);
  if (!hostname) return false;
  const allowed = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);
  const appUrl = String(process.env.APP_URL || '').trim();
  if (appUrl) {
    try {
      const parsed = new URL(appUrl);
      if (parsed.hostname) allowed.add(parsed.hostname.toLowerCase());
    } catch {
      // ignore malformed APP_URL
    }
  }
  for (const key of ['VERCEL_URL', 'VERCEL_BRANCH_URL', 'VERCEL_PROJECT_PRODUCTION_URL']) {
    const raw = String(process.env[key] || '').trim();
    if (raw) {
      try {
        const parsed = new URL(raw.includes('://') ? raw : `https://${raw}`);
        if (parsed.hostname) allowed.add(parsed.hostname.toLowerCase());
      } catch {
        // ignore malformed Vercel URL
      }
    }
  }
  for (const extra of String(process.env.ALLOWED_HOSTS || '').split(',')) {
    const cleaned = extractHostname(extra);
    if (cleaned) allowed.add(cleaned);
  }
  if (allowed.has(hostname)) return true;
  return TRUSTED_HOST_SUFFIXES.some((suffix) => hostname === suffix.slice(1) || hostname.endsWith(suffix));
}

function assertSafeOutboundUrl(rawUrl, allowedHosts) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('Blocked unsafe outbound URL.');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!allowedHosts.has(hostname)) {
    throw new Error('Blocked outbound host outside allowlist.');
  }
  return parsed.toString();
}

function parsePositiveInt(val) {
  const s = String(val ?? '').trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function hasNullByte(val) {
  if (typeof val === 'string') return val.includes('\0');
  if (Array.isArray(val)) return val.some(hasNullByte);
  if (val && typeof val === 'object') return Object.values(val).some(hasNullByte);
  return false;
}

function isSameOrigin(req) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.origin || req.headers.referer;
  if (!origin) return false;
  const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  try {
    const parsed = new URL(origin);
    if (parsed.host.toLowerCase() !== expectedHost) return false;
    if (xfProto) return parsed.protocol === `${xfProto}:`;
    const reqProto = req.secure ? 'https:' : 'http:';
    return parsed.protocol === reqProto || (site === 'same-origin' && (parsed.protocol === 'https:' || parsed.protocol === 'http:'));
  } catch {
    return false;
  }
}

// ---- Security & Static middleware ----
app.disable('x-powered-by');
app.use('/static', express.static(STATIC_DIR));
app.use(express.json({ limit: '50mb' }));

app.use((req, res, next) => {
  res.locals.cspNonce = crypto.randomBytes(16).toString('base64url');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; " +
      `script-src 'self' 'nonce-${res.locals.cspNonce}' https://cdn.jsdelivr.net https://www.youtube.com https://s.ytimg.com; ` +
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
      'font-src https://fonts.gstatic.com; ' +
      "img-src 'self' data: blob: https://i.ytimg.com https://*.ytimg.com; " +
      "frame-src 'self' blob: https://www.youtube.com https://www.youtube-nocookie.com; " +
      "connect-src 'self'; object-src 'self' blob:; base-uri 'self'; form-action 'self'; " +
      "frame-ancestors 'self' https://aistudio.google.com https://*.google.com https://*.usercontent.goog"
  );
  if (!req.path.startsWith('/static/')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  const hostHeader = String(req.headers.host || '');
  if (!isTrustedHost(hostHeader)) {
    return res.status(403).json({ error: 'Untrusted host header blocked.' });
  }
  const xfHost = String(req.headers['x-forwarded-host'] || '').trim();
  if (xfHost && xfHost.split(',').some((h) => !isTrustedHost(h))) {
    return res.status(403).json({ error: 'Untrusted forwarded host header blocked.' });
  }
  if (hasNullByte(req.originalUrl) || hasNullByte(req.query) || hasNullByte(req.body)) {
    return res.status(400).json({ error: 'Invalid request parameters.' });
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !isSameOrigin(req)) {
    return res.status(403).json({ error: 'Cross-site request blocked.' });
  }
  next();
});

const PUBLIC_PATHS = new Set(['/login', '/api/auth/login']);

app.use((req, res, next) => {
  if (PUBLIC_PATHS.has(req.path) || req.path.startsWith('/static/')) return next();
  const user = currentUser(req, res);
  if (!user) {
    if (req.path.startsWith('/api/')) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    return res.redirect('/login');
  }
  req.authUser = user;
  next();
});

function renderTemplate(filename, nonce) {
  const filePath = path.join(TEMPLATES_DIR, filename);
  let html = fs.readFileSync(filePath, 'utf8');
  html = html.replace(/\{\{\s*url_for\(\s*['"]static['"]\s*,\s*filename=['"]([^'"]+)['"]\s*\)\s*\}\}/g, '/static/$1');
  html = html.replace(/\{\{\s*csp_nonce\s*\}\}/g, nonce || '');
  return html;
}

// ---- Page routes ----
app.get('/login', (req, res) => {
  if (currentUser(req, res)) return res.redirect('/');
  res.type('html').send(renderTemplate('login.html', res.locals.cspNonce));
});
app.get('/', (req, res) => res.type('html').send(renderTemplate('index.html', res.locals.cspNonce)));
app.get('/reports', (req, res) => res.type('html').send(renderTemplate('reports.html', res.locals.cspNonce)));
app.get('/custom-charts', (req, res) => res.type('html').send(renderTemplate('custom_charts.html', res.locals.cspNonce)));
app.get('/manual', (req, res) => res.type('html').send(renderTemplate('manual.html', res.locals.cspNonce)));
app.get('/profile', (req, res) => res.type('html').send(renderTemplate('profile.html', res.locals.cspNonce)));

// ---- Auth API ----
app.post('/api/auth/login', async (req, res) => {
  const password = req.body?.password;
  const ip = clientIp(req);

  if (typeof password !== 'string' || password.length < 1 || password.length > 128) {
    return res.status(400).json({
      error: 'Enter your password.',
      fields: ['password'],
      fieldErrors: { password: 'Password is required.' },
    });
  }

  const wait = throttleWait('owner', ip);
  if (wait) {
    res.setHeader('Retry-After', String(wait));
    return res.status(429).json({
      error: `Too many attempts. Try again in ${wait} seconds.`,
      fields: ['password'],
      fieldErrors: { password: `Locked for ${wait} seconds.` },
    });
  }

  if (verifyPbkdf2Hash(SINGLE_USER_PASSWORD_HASH, password)) {
    clearLoginFailures('owner');
    const now = Date.now() / 1000;
    const sid = crypto.randomBytes(32).toString('base64url');
    setSessionCookie(req, res, {
      sid,
      boot: SERVER_BOOT_ID,
      uid: 'single:1',
      username: SINGLE_USER_NAME,
      email: '',
      sv: 1,
      loginAt: now,
      lastSeen: now,
    });
    return res.json({ ok: true, username: SINGLE_USER_NAME });
  }

  recordLoginFailure('owner', ip);
  await new Promise((r) => setTimeout(r, 250 + Math.random() * 250));
  return res.status(401).json({
    error: 'Incorrect password.',
    fields: ['password'],
    fieldErrors: { password: 'Incorrect password.' },
  });
});

app.post('/api/auth/change-password', (req, res) => {
  res.status(403).json({ error: 'Single-user fixed password mode is active.' });
});

app.get('/api/auth/security-alerts', (req, res) => res.json([]));
app.post('/api/auth/security-alerts/clear', (req, res) => res.json({ ok: true }));

app.post('/api/auth/logout', (req, res) => {
  if (req.authUser?.sid) {
    getDb().prepare('INSERT OR IGNORE INTO revoked_sessions (sid, revoked_at) VALUES (?, ?)').run(req.authUser.sid, Date.now() / 1000);
  }
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  res.json({ username: req.authUser.username, email: '' });
});

// ---- Graph config & company colors ----
function loadGraphConfig() {
  const d = getDb();
  const cfg = JSON.parse(JSON.stringify(DEFAULT_GRAPH_CONFIG));
  const row = d.prepare('SELECT config_json FROM graph_preferences WHERE id = 1').get();
  if (row?.config_json) {
    try {
      const saved = JSON.parse(row.config_json);
      for (const k of ['fontFamily', 'fontSize', 'fontWeight', 'textColor', 'lineWidth', 'showDataLabels', 'showGrid', 'legendPosition', 'updatedAt']) {
        if (k in saved) cfg[k] = saved[k];
      }
      if (saved.chartColors && typeof saved.chartColors === 'object') Object.assign(cfg.chartColors, saved.chartColors);
      if (saved.customTitles && typeof saved.customTitles === 'object') Object.assign(cfg.customTitles, saved.customTitles);
      if (saved.chartTypes && typeof saved.chartTypes === 'object') Object.assign(cfg.chartTypes, saved.chartTypes);
      if (Array.isArray(saved.customCharts)) cfg.customCharts = saved.customCharts;
    } catch {
      // ignore invalid JSON
    }
  }
  const ccRows = d.prepare('SELECT id, company, color, note, icon, icon_data_url, updated_at FROM company_colors ORDER BY updated_at DESC').all();
  cfg.companyColors = ccRows.map((r) => ({
    id: r.id,
    company: r.company,
    color: r.color,
    icon: r.icon || 'building',
    iconDataUrl: r.icon_data_url || '',
    note: r.note,
    updatedAt: r.updated_at,
  }));
  return cfg;
}

function persistGraphConfig(patch) {
  const current = loadGraphConfig();
  for (const k of ['fontFamily', 'fontSize', 'fontWeight', 'textColor', 'lineWidth', 'showDataLabels', 'showGrid', 'legendPosition']) {
    if (k in patch) current[k] = patch[k];
  }
  if (patch.chartColors && typeof patch.chartColors === 'object') Object.assign(current.chartColors, patch.chartColors);
  if (patch.customTitles && typeof patch.customTitles === 'object') Object.assign(current.customTitles, patch.customTitles);
  if (patch.chartTypes && typeof patch.chartTypes === 'object') Object.assign(current.chartTypes, patch.chartTypes);
  if (Array.isArray(patch.customCharts)) current.customCharts = patch.customCharts.slice(0, 20);
  current.updatedAt = new Date().toISOString();
  const toSave = { ...current };
  delete toSave.companyColors;
  getDb()
    .prepare('INSERT INTO graph_preferences (id, config_json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET config_json=excluded.config_json')
    .run(JSON.stringify(toSave));
  return loadGraphConfig();
}

function upsertCompanyColorRules(rules) {
  const d = getDb();
  const nowIso = new Date().toISOString();
  const stmt = d.prepare(`
    INSERT INTO company_colors (id, company, color, note, icon, icon_data_url, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      company=excluded.company, color=excluded.color, note=excluded.note,
      icon=excluded.icon, icon_data_url=excluded.icon_data_url, updated_at=excluded.updated_at
  `);
  for (const rule of rules) {
    const company = String(rule.company || '').trim();
    const color = String(rule.color || '').trim();
    if (!company || !color) continue;
    const ruleId = company.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || `co_${Date.now()}`;
    stmt.run(ruleId, company, color, String(rule.note || '').trim(), String(rule.icon || 'building').trim(), String(rule.iconDataUrl || '').trim(), nowIso);
  }
  return loadGraphConfig();
}

app.get('/api/graph-config', (req, res) => res.json(loadGraphConfig()));
app.post('/api/graph-config', (req, res) => res.json(persistGraphConfig(req.body || {})));

app.post('/api/company-colors', (req, res) => {
  const body = req.body || {};
  let rules = body.rules;
  if (!Array.isArray(rules)) {
    rules = body.company && body.color
      ? [{ company: body.company, color: body.color, icon: body.icon || 'building', iconDataUrl: body.iconDataUrl || '', note: body.note || '' }]
      : [];
  }
  res.json(upsertCompanyColorRules(rules));
});

app.delete('/api/company-colors/:id', (req, res) => {
  getDb().prepare('DELETE FROM company_colors WHERE id = ?').run(req.params.id);
  res.json(loadGraphConfig());
});

// ---- Profile & Personal Files ----
app.get('/api/profile', (req, res) => {
  const row = getDb().prepare('SELECT * FROM user_profile WHERE id = 1').get();
  if (!row) {
    return res.json({ fullName: '', role: '', department: '', employeeId: '', email: '', phone: '', notes: '', photoDataUrl: '', updatedAt: '' });
  }
  res.json({
    fullName: row.full_name,
    role: row.role,
    department: row.department,
    employeeId: row.employee_id,
    email: row.email,
    phone: row.phone,
    notes: row.notes,
    photoDataUrl: row.photo_data_url,
    updatedAt: row.updated_at,
  });
});

app.post('/api/profile', (req, res) => {
  const data = req.body || {};
  const updatedAt = new Date().toISOString();
  getDb()
    .prepare(`
      INSERT INTO user_profile (id, full_name, role, department, employee_id, email, phone, notes, photo_data_url, updated_at)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        full_name=excluded.full_name, role=excluded.role, department=excluded.department,
        employee_id=excluded.employee_id, email=excluded.email, phone=excluded.phone,
        notes=excluded.notes, photo_data_url=excluded.photo_data_url, updated_at=excluded.updated_at
    `)
    .run(
      String(data.fullName || ''),
      String(data.role || ''),
      String(data.department || ''),
      String(data.employeeId || ''),
      String(data.email || ''),
      String(data.phone || ''),
      String(data.notes || ''),
      String(data.photoDataUrl || ''),
      updatedAt
    );
  res.json({ ...data, updatedAt });
});

// Clean binary-safe multipart/form-data parser
function parseMultipart(req, maxBytes = 100 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const ct = req.headers['content-type'] || '';
    const m = ct.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
    if (!m) return reject(new Error('Missing multipart boundary'));
    const boundary = `--${m[1] || m[2]}`;
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        return reject(new Error('Upload exceeds 100 MB limit'));
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      const sep = Buffer.from(boundary, 'latin1');
      const files = [];
      let idx = buf.indexOf(sep);
      while (idx !== -1) {
        const nextIdx = buf.indexOf(sep, idx + sep.length);
        if (nextIdx === -1) break;
        let part = buf.subarray(idx + sep.length, nextIdx);
        if (part.subarray(0, 2).toString('latin1') === '\r\n') part = part.subarray(2);
        if (part.subarray(part.length - 2).toString('latin1') === '\r\n') part = part.subarray(0, part.length - 2);
        const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
        if (headerEnd !== -1) {
          const headStr = part.subarray(0, headerEnd).toString('utf8');
          const body = part.subarray(headerEnd + 4);
          const fnMatch = headStr.match(/filename="([^"]*)"/i);
          const nameMatch = headStr.match(/name="([^"]*)"/i);
          const typeMatch = headStr.match(/Content-Type:\s*([^\r\n]+)/i);
          if (fnMatch) {
            files.push({
              fieldName: nameMatch ? nameMatch[1] : 'file',
              filename: path.basename(fnMatch[1] || 'file'),
              mimetype: typeMatch ? typeMatch[1].trim() : 'application/octet-stream',
              buffer: body,
            });
          }
        }
        idx = nextIdx;
      }
      resolve(files);
    });
    req.on('error', reject);
  });
}

app.get('/api/personal-files', (req, res) => {
  const rows = getDb().prepare('SELECT id, name, mime_type, size, data_url, uploaded_at FROM personal_files ORDER BY id DESC').all();
  res.json(rows.map((r) => ({ id: String(r.id), name: r.name, mimeType: r.mime_type, size: r.size, dataUrl: r.data_url, uploadedAt: r.uploaded_at })));
});

app.post('/api/personal-files', async (req, res) => {
  try {
    const files = await parseMultipart(req);
    if (!files.length) return res.status(400).json({ error: 'No files uploaded' });
    const uploadedAt = new Date().toISOString();
    const stmt = getDb().prepare('INSERT INTO personal_files (name, mime_type, size, data_url, uploaded_at) VALUES (?, ?, ?, ?, ?)');
    const saved = [];
    for (const f of files) {
      if (f.buffer.length > 20 * 1024 * 1024) {
        return res.status(400).json({ error: `File '${f.filename}' exceeds 20 MB vault limit.` });
      }
      const dataUrl = `data:${f.mimetype};base64,${f.buffer.toString('base64')}`;
      const info = stmt.run(f.filename, f.mimetype, f.buffer.length, dataUrl, uploadedAt);
      saved.push({ id: String(info.lastInsertRowid), name: f.filename, mimeType: f.mimetype, size: f.buffer.length, dataUrl, uploadedAt });
    }
    res.status(201).json(saved);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/personal-files/:id', (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid file ID' });
  getDb().prepare('DELETE FROM personal_files WHERE id = ?').run(id);
  res.json({ deleted: id });
});

// ---- Music player ----
const YT_RE = /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/;
app.get('/api/music/youtube-search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ results: [] });
  const m = q.match(YT_RE);
  const directId = m ? m[1] : /^[A-Za-z0-9_-]{11}$/.test(q) ? q : null;
  if (directId) {
    let title = `YouTube Track (${directId})`;
    let channel = 'YouTube';
    let thumb = `https://i.ytimg.com/vi/${directId}/hqdefault.jpg`;
    try {
      const safeUrl = assertSafeOutboundUrl(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${directId}`)}&format=json`,
        new Set(['www.youtube.com'])
      );
      const oe = await fetch(safeUrl, { redirect: 'manual' });
      if (oe.ok) {
        const meta = await oe.json();
        title = meta.title || title;
        channel = meta.author_name || channel;
        thumb = meta.thumbnail_url || thumb;
      }
    } catch {
      // ignore
    }
    return res.json({ results: [{ videoId: directId, title, channel, duration: '', thumbnailUrl: thumb }] });
  }
  return res.json({ results: [] });
});

app.get('/api/music/tracks', (req, res) => {
  const rows = getDb().prepare('SELECT id, video_id, title, channel, duration, thumbnail_url, added_at FROM music_tracks ORDER BY id DESC').all();
  res.json(rows.map((r) => ({ id: r.id, videoId: r.video_id, title: r.title, channel: r.channel, duration: r.duration, thumbnailUrl: r.thumbnail_url, addedAt: r.added_at })));
});

app.post('/api/music/tracks', (req, res) => {
  const body = req.body || {};
  const vid = String(body.videoId || '').trim();
  if (!/^[A-Za-z0-9_-]{11}$/.test(vid)) return res.status(400).json({ error: 'Valid 11-character YouTube video ID required.' });
  const title = String(body.title || `YouTube Track (${vid})`).trim().slice(0, 200);
  const channel = String(body.channel || 'YouTube').trim().slice(0, 120);
  const duration = String(body.duration || '').trim().slice(0, 30);
  const thumb = `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`;
  const addedAt = new Date().toISOString();
  getDb()
    .prepare(`
      INSERT INTO music_tracks (video_id, title, channel, duration, thumbnail_url, added_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(video_id) DO UPDATE SET title=excluded.title, channel=excluded.channel, duration=excluded.duration, thumbnail_url=excluded.thumbnail_url, added_at=excluded.added_at
    `)
    .run(vid, title, channel, duration, thumb, addedAt);
  const row = getDb().prepare('SELECT id, video_id, title, channel, duration, thumbnail_url, added_at FROM music_tracks WHERE video_id = ?').get(vid);
  res.status(201).json({ id: row.id, videoId: row.video_id, title: row.title, channel: row.channel, duration: row.duration, thumbnailUrl: row.thumbnail_url, addedAt: row.added_at });
});

app.delete('/api/music/tracks/:id', (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid track ID' });
  getDb().prepare('DELETE FROM music_tracks WHERE id = ?').run(id);
  res.json({ deleted: id });
});

// ---- Saved Graph Reports & Custom Charts ----
app.get('/api/graph-reports', (req, res) => {
  const rows = getDb().prepare('SELECT id, batch_id, batch_name, title, notes, config_json, summary_json, created_at FROM saved_graph_reports ORDER BY created_at DESC').all();
  res.json(rows.map((r) => ({
    id: r.id,
    batchId: r.batch_id,
    batchName: r.batch_name,
    title: r.title,
    notes: r.notes,
    config: JSON.parse(r.config_json),
    summarySnapshot: JSON.parse(r.summary_json),
    createdAt: r.created_at,
  })));
});

app.post('/api/graph-reports', (req, res) => {
  const body = req.body || {};
  const nowIso = new Date().toISOString();
  const repId = `gr_${Date.now()}`;
  const cfg = body.config || loadGraphConfig();
  const summary = body.summarySnapshot || {};
  getDb()
    .prepare('INSERT INTO saved_graph_reports (id, batch_id, batch_name, title, notes, config_json, summary_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(repId, Number(body.batchId || 0), String(body.batchName || 'Workbook Report'), String(body.title || 'Customized Graph Report'), String(body.notes || ''), JSON.stringify(cfg), JSON.stringify(summary), nowIso);
  res.status(201).json({ id: repId, batchId: Number(body.batchId || 0), batchName: String(body.batchName || 'Workbook Report'), title: String(body.title || 'Customized Graph Report'), notes: String(body.notes || ''), config: cfg, summarySnapshot: summary, createdAt: nowIso });
});

app.delete('/api/graph-reports/:id', (req, res) => {
  getDb().prepare('DELETE FROM saved_graph_reports WHERE id = ?').run(req.params.id);
  res.json({ deleted: req.params.id });
});

function serializeCustomChartRow(r) {
  return {
    id: r.id,
    chartType: r.chart_type,
    reportName: r.report_name,
    notes: r.notes,
    variables: JSON.parse(r.variables_json || '[]'),
    entries: JSON.parse(r.entries_json || '[]'),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

app.get('/api/custom-charts', (req, res) => {
  const rows = getDb().prepare('SELECT * FROM custom_charts ORDER BY updated_at DESC').all();
  res.json(rows.map(serializeCustomChartRow));
});

function upsertCustomChart(chartId, body) {
  const reportName = String(body.reportName || '').trim();
  const rawType = String(body.chartType || 'bar');
  const chartType = ['line', 'bar', 'horizontalBar', 'pie', 'doughnut'].includes(rawType) ? rawType : 'bar';
  const variables = Array.isArray(body.variables) ? body.variables : [];
  const entries = Array.isArray(body.entries) ? body.entries : [];
  const nowIso = new Date().toISOString();
  const d = getDb();
  const existing = d.prepare('SELECT created_at FROM custom_charts WHERE id = ?').get(chartId);
  const createdAt = existing ? existing.created_at : nowIso;
  d.prepare(`
    INSERT INTO custom_charts (id, chart_type, report_name, notes, variables_json, entries_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET chart_type=excluded.chart_type, report_name=excluded.report_name, notes=excluded.notes,
      variables_json=excluded.variables_json, entries_json=excluded.entries_json, updated_at=excluded.updated_at
  `).run(chartId, chartType, reportName, String(body.notes || ''), JSON.stringify(variables), JSON.stringify(entries), createdAt, nowIso);
  return serializeCustomChartRow(d.prepare('SELECT * FROM custom_charts WHERE id = ?').get(chartId));
}

app.post('/api/custom-charts', (req, res) => {
  const body = req.body || {};
  if (!String(body.reportName || '').trim()) return res.status(400).json({ error: 'Report name is required.' });
  const chartId = String(body.id || '').trim() || `cmc_${Date.now()}`;
  res.status(201).json(upsertCustomChart(chartId, body));
});

app.put('/api/custom-charts/:id', (req, res) => {
  const body = req.body || {};
  if (!String(body.reportName || '').trim()) return res.status(400).json({ error: 'Report name is required.' });
  res.json(upsertCustomChart(req.params.id, body));
});

app.delete('/api/custom-charts/:id', (req, res) => {
  getDb().prepare('DELETE FROM custom_charts WHERE id = ?').run(req.params.id);
  res.json({ deleted: req.params.id });
});

// ---- Workbook parsing, analytics & pivots ----
function deserializeRows(rec) {
  if (rec.rows_blob) {
    return JSON.parse(zlib.inflateSync(Buffer.from(rec.rows_blob)).toString('utf8'));
  }
  return JSON.parse(rec.rows_json || '[]');
}

function serializeRows(rows) {
  return zlib.deflateSync(Buffer.from(JSON.stringify(rows), 'utf8'), { level: 6 });
}

function classifyColumn(header, values) {
  const h = header.trim().toLowerCase();
  let category = 'step5_ageing_summary';
  let isDate = false;
  let isNumeric = false;
  if (/^(area|status\s*2|request\s*age|elapsed\s*to\s*closure|date\s*today|priorit\s*based\s*sla|required\s*end\s*sla|sla\s*adherence|due\s*date)$/.test(h)) {
    category = 'step1_sla_timing';
    if (/^(request\s*age|elapsed\s*to\s*closure|priorit\s*based\s*sla|required\s*end\s*sla)$/.test(h)) isNumeric = true;
    if (/^(date\s*today|due\s*date)$/.test(h)) isDate = true;
  } else if (/^(sort\s*field|main\s*workctr|planner\s*group|notifictn\s*type|coding\s*code\s*txt|priority)$|(sort\s*field|work\s*ctr|workcenter|planner\s*group|notifictn|coding\s*code|^priority$)/.test(h)) {
    category = 'step2_work_priority';
  } else if (/^(notif\.?\s*date|completn\s*date|completion\s*date|notification|description)$/.test(h)) {
    category = 'step3_notif_details';
    if (h.includes('date')) isDate = true;
  } else if (/^(system\s*status|user\s*status|equipment|description2|created\s*by|reported\s*by|partner\s*resp\.?|descempl\.?\s*resp\.?)$|(system\s*status|user\s*status|equipment|description\s*2|created\s*by|reported\s*by|partner\s*resp|descempl)/.test(h)) {
    category = 'step4_equip_personnel';
  } else if (/(lead\s*time|sla\s*due\s*date|procurement|incomplete|sla\s*status|prf\s*age|prf\s*description|age\s*difference|ageing|aging|column1|^year2?$|^month$)/.test(h)) {
    category = 'step5_ageing_summary';
    if (/(lead\s*time|sla\s*due\s*date|prf\s*age|age\s*difference|^year2?$|^month$)/.test(h)) isNumeric = true;
  }
  const nonNull = values.filter((v) => v !== null && String(v).trim() !== '').slice(0, 200);
  if (!isNumeric && !isDate && nonNull.length) {
    const numCnt = nonNull.filter((v) => typeof v === 'number' || /^-?\d+(\.\d+)?$/.test(String(v).trim())).length;
    if (numCnt / nonNull.length >= 0.75 && !/(notification|equipment|sort\s*field|due\s*date)/.test(h)) isNumeric = true;
  }
  return { category, categoryLabel: CATEGORY_DEFINITIONS[category], isNumeric, isDate };
}

function cleanCellValue(val, headerLower) {
  if (val === undefined || val === null) return null;
  if (typeof val === 'boolean') return String(val);
  if (/^due\s*date$/.test(headerLower)) {
    const s = String(val).trim();
    return s === '0' ? '00000000' : s || null;
  }
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    const snapped = new Date(val.getTime() + 12 * 3600 * 1000);
    return `${snapped.getUTCMonth() + 1}/${snapped.getUTCDate()}/${snapped.getUTCFullYear()}`;
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return null;
    const num = Number.isInteger(val) ? val : Math.round(val * 100) / 100;
    if (/(notif\.?\s*date|completn\s*date|completion\s*date|date\s*today)/.test(headerLower) && num > 20000 && num < 80000) {
      const dt = new Date(Date.UTC(1899, 11, 30) + Math.trunc(num) * 86400000);
      return `${dt.getUTCMonth() + 1}/${dt.getUTCDate()}/${dt.getUTCFullYear()}`;
    }
    return num;
  }
  const text = String(val).trim();
  return text === '' ? null : text;
}

function parseWorkbookBuffer(buffer, filename) {
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  if (!wb.SheetNames.length) throw new Error('The uploaded workbook contains no sheets.');
  let sheetName = wb.SheetNames.find((n) => PREFERRED_SHEET_NAMES.has(n.trim().toLowerCase())) || wb.SheetNames[0];
  const ws = wb.Sheets[sheetName];
  const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null });
  if (!aoa.length) throw new Error('Uploaded sheet must include a header row and at least one data row.');
  let headerIdx = aoa.findIndex((r) => Array.isArray(r) && r.filter((c) => c !== null && String(c).trim() !== '').length >= 2);
  if (headerIdx < 0) headerIdx = aoa.findIndex((r) => Array.isArray(r) && r.some((c) => c !== null && String(c).trim() !== ''));
  if (headerIdx < 0) throw new Error('Uploaded sheet must include a header row and at least one data row.');

  const headerList = [...aoa[headerIdx]];
  while (headerList.length > 1 && (headerList[headerList.length - 1] === null || String(headerList[headerList.length - 1]).trim() === '')) {
    headerList.pop();
  }
  const rawHeaders = headerList.map((h, i) => (h !== null && String(h).trim() !== '' ? String(h).trim() : `Column ${i + 1}`));
  const used = new Set();
  const keys = rawHeaders.map((h, i) => {
    const base = h.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || `col_${i + 1}`;
    let k = base;
    let sfx = 2;
    while (used.has(k)) {
      k = `${base}_${sfx++}`;
    }
    used.add(k);
    return k;
  });
  const hLowers = rawHeaders.map((h) => h.toLowerCase());
  const rows = [];
  for (let r = headerIdx + 1; r < aoa.length; r++) {
    const rowVals = aoa[r];
    if (!Array.isArray(rowVals)) continue;
    const cells = {};
    let hasVal = false;
    for (let c = 0; c < rawHeaders.length; c++) {
      const cleaned = cleanCellValue(rowVals[c], hLowers[c]);
      cells[keys[c]] = cleaned;
      if (cleaned !== null) hasVal = true;
    }
    if (hasVal) rows.push({ rowIndex: rows.length + 1, cells });
  }
  if (!rows.length) throw new Error('No populated data rows were found in the uploaded sheet.');
  const columns = keys.map((k, idx) => {
    const nonEmpty = rows.map((r) => r.cells[k]).filter((v) => v !== null);
    const meta = classifyColumn(rawHeaders[idx], nonEmpty.slice(0, 200));
    return {
      key: k,
      label: rawHeaders[idx],
      category: meta.category,
      categoryLabel: meta.categoryLabel,
      isNumeric: meta.isNumeric,
      isDate: meta.isDate,
      nonEmptyCount: nonEmpty.length,
      uniqueCount: new Set(nonEmpty.slice(0, 5000).map(String)).size,
    };
  });
  return { fileName: filename, sheetName, rowCount: rows.length, columnCount: columns.length, columns, rows };
}

function findColKey(columns, patterns) {
  for (const pat of patterns) {
    for (const c of columns) {
      if (pat.test(c.label.trim().toLowerCase())) return c.key;
    }
  }
  return null;
}

function resolveKeys(columns) {
  return {
    location: findColKey(columns, [
      /^location$/,
      /^loc\.?$/,
      /functional\s*loc|func\.?\s*loc|maint\.?\s*loc|location/,
      /^plant$/,
      /\b(plant|site|branch|building|facility|station|campus|warehouse|depot|city|address)\b/,
    ]),
    workcenter: findColKey(columns, [/^main\s*workctr$/, /^main\s*work\s*center$/, /work\s*ctr|work\s*center/, /dept|department|category|group/]),
    priority: findColKey(columns, [/^priority$/, /priorit/]),
    sla_status: findColKey(columns, [/^sla\s*status$/, /sla\s*adherence/, /^sla$/]),
    status2: findColKey(columns, [/^status\s*2$/, /^status$/, /^user\s*status$/, /^system\s*status$/, /status/]),
    ageing: findColKey(columns, [/^ageing$/, /^aging$/]),
    planner: findColKey(columns, [/^planner\s*group$/, /planner/]),
    coding: findColKey(columns, [/^coding\s*code\s*txt$/, /coding/, /^notifictn\s*type$/]),
    area: findColKey(columns, [/^area$/, /\barea\b|region|zone|sector|territory/]),
    elapsed: findColKey(columns, [/^elapsed\s*to\s*closure$/, /elapsed/, /lead\s*time/]),
    request_age: findColKey(columns, [/^request\s*age$/, /^prf\s*age$/]),
    notif_date: findColKey(columns, [/^notif\.?\s*date$/, /^notification\s*date$/, /created\s*(on|date|at)|date\s*created/, /^(report|order|posting|request|start|trans(action)?|entry|log|opened)\s*date$/, /^created$/, /^date$/]),
    completn_date: findColKey(columns, [/^completn\.?\s*date$/, /completion\s*date|closed\s*date|finish.*date|end\s*date/]),
    year: findColKey(columns, [/^year$/, /^year2$/, /^fiscal\s*year$/]),
    month: findColKey(columns, [/^month$/]),
    notification: findColKey(columns, [/^notification$/, /^id$/]),
    description: findColKey(columns, [/^description$/, /^description2$/]),
    created_by: findColKey(columns, [/^created\s*by$/]),
    company: findColKey(columns, [/(company|client|vendor|contractor|supplier|customer|entity|org)/, /^area$/, /^main\s*workctr$/]),
  };
}

function toNum(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const n = Number(String(v).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : null;
}

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_MAP = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

function makeValidUtcDate(yr, mo, dy) {
  if (!Number.isInteger(yr) || yr < 1990 || yr > 2100) return null;
  if (!Number.isInteger(mo) || mo < 1 || mo > 12) return null;
  if (!Number.isInteger(dy) || dy < 1 || dy > 31) return null;
  const dt = new Date(Date.UTC(yr, mo - 1, dy));
  if (dt.getUTCFullYear() !== yr || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== dy) return null;
  return dt;
}

function parseFlexibleDate(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    const dt = new Date(Date.UTC(1899, 11, 30) + Math.trunc(v) * 86400000);
    return dt.getUTCFullYear() >= 1990 && dt.getUTCFullYear() <= 2100 ? dt : null;
  }
  const s = String(v).trim();
  if (!s || s === '00000000') return null;
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const serial = Number(s);
    if (serial > 20000 && serial < 80000) {
      const dt = new Date(Date.UTC(1899, 11, 30) + Math.trunc(serial) * 86400000);
      return dt.getUTCFullYear() >= 1990 && dt.getUTCFullYear() <= 2100 ? dt : null;
    }
  }
  if (/^\d{8}$/.test(s)) {
    return makeValidUtcDate(+s.slice(0, 4), +s.slice(4, 6), +s.slice(6, 8));
  }
  const mIso = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (mIso) {
    return makeValidUtcDate(+mIso[1], +mIso[2], +mIso[3]);
  }
  const mDot = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})/);
  if (mDot) {
    const yr = mDot[3].length === 2 ? 2000 + +mDot[3] : +mDot[3];
    const p1 = +mDot[1];
    const p2 = +mDot[2];
    if (p2 > 12 && p1 <= 12) return makeValidUtcDate(yr, p1, p2);
    return makeValidUtcDate(yr, p2, p1);
  }
  const mSlash = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})/);
  if (mSlash) {
    const yr = mSlash[3].length === 2 ? 2000 + +mSlash[3] : +mSlash[3];
    const p1 = +mSlash[1];
    const p2 = +mSlash[2];
    if (p1 > 12 && p2 <= 12) return makeValidUtcDate(yr, p2, p1);
    return makeValidUtcDate(yr, p1, p2);
  }
  const sDateOnly = s.replace(/([Tt ]\d{1,2}:\d{2}.*)$/, '').trim();
  const mText = sDateOnly.match(/^(\d{1,2})[-\s]([A-Za-z]{3,9})[-\s,]+(\d{2,4})$/);
  if (mText) {
    const mo = MONTH_MAP[mText[2].toLowerCase()];
    const yr = mText[3].length === 2 ? 2000 + +mText[3] : +mText[3];
    if (mo) return makeValidUtcDate(yr, mo, +mText[1]);
  }
  const mMonthFirst = sDateOnly.match(/^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{2,4})$/);
  if (mMonthFirst) {
    const mo = MONTH_MAP[mMonthFirst[1].toLowerCase()];
    const yr = mMonthFirst[3].length === 2 ? 2000 + +mMonthFirst[3] : +mMonthFirst[3];
    if (mo) return makeValidUtcDate(yr, mo, +mMonthFirst[2]);
  }
  return null;
}

function getIsoWeekInfo(dt) {
  const tmp = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate()));
  const dayNum = tmp.getUTCDay() || 7;
  const monday = new Date(tmp.getTime() - (dayNum - 1) * 86400000);
  tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((tmp - yearStart) / 86400000 + 1) / 7);
  return { isoYear: tmp.getUTCFullYear(), isoWeek: weekNo, monday };
}

const NON_DATE_TOKENS = new Set(['', '0', '00000000', '-', '—', '--', 'na', 'n/a', 'null', 'none']);

function parseMonthNum(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = toNum(v);
  if (n !== null && Number.isInteger(n) && n >= 1 && n <= 12) return n;
  const s = String(v).trim().toLowerCase();
  if (!s) return null;
  if (MONTH_MAP[s]) return MONTH_MAP[s];
  const mPrefix = s.match(/^([a-z]{3,9})/);
  if (mPrefix && MONTH_MAP[mPrefix[1]]) return MONTH_MAP[mPrefix[1]];
  return null;
}

function classifyOutcome(cells, keys) {
  const st = keys.status2 ? String(cells[keys.status2] || '').trim().toLowerCase() : '';
  const sla = keys.sla_status ? String(cells[keys.sla_status] || '').trim().toLowerCase() : '';
  const rawComp = keys.completn_date ? String(cells[keys.completn_date] ?? '').trim().toLowerCase() : '';
  const hasCompDate = Boolean(keys.completn_date && !NON_DATE_TOKENS.has(rawComp));
  const isClosed =
    st.includes('closed') ||
    st.includes('comp') ||
    st.includes('done') ||
    st.includes('clsd') ||
    st.includes('teco') ||
    hasCompDate;
  const isZeroPct = /^0(\.0+)?%$/.test(sla);
  const isOverdue =
    isZeroPct ||
    sla.includes('overdue') ||
    sla.includes('breach') ||
    sla.includes('late') ||
    sla.includes('beyond') ||
    sla.includes('miss') ||
    sla.includes('delay') ||
    sla.includes('exceed') ||
    sla.includes('fail');
  const isOnTime =
    !isOverdue &&
    !['', 'n/a', 'na', 'none', 'null', '-', 'open', 'pending'].includes(sla) &&
    (sla.includes('on time') ||
      sla.includes('on-time') ||
      sla.includes('ontime') ||
      sla.includes('met') ||
      sla.includes('adher') ||
      sla.includes('within') ||
      sla.includes('pass') ||
      sla.includes('ok') ||
      sla.includes('complian') ||
      sla.includes('%') ||
      /^\d+\s*-\s*\d+/.test(sla));
  return [isClosed, isOverdue, isOnTime];
}

function cellText(v) {
  return v === null || v === undefined ? '' : String(v).trim();
}

function parseColFilters(raw, columns) {
  if (!raw || String(raw).length > 200000) return {};
  try {
    const parsed = JSON.parse(String(raw));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const valid = new Set(columns.map((c) => c.key));
    const out = {};
    for (const [k, vals] of Object.entries(parsed).slice(0, MAX_FILTER_COLS)) {
      if (valid.has(k) && Array.isArray(vals) && vals.length) {
        out[k] = new Set(vals.slice(0, MAX_FILTER_VALUES).map(String));
      }
    }
    return out;
  } catch {
    return {};
  }
}

const NON_RECORD_DATE_COL_RE = /\b(date\s*today|today|due\s*date|sla\s*due|required\s*end|run\s*date|print\s*date)\b/i;

function extractRowDate(cells, keys, columns = null) {
  let dt = keys.notif_date ? parseFlexibleDate(cells[keys.notif_date]) : null;
  if (!dt && keys.completn_date) dt = parseFlexibleDate(cells[keys.completn_date]);
  if (!dt && keys.year && keys.month) {
    const yv = toNum(cells[keys.year]);
    const mv = parseMonthNum(cells[keys.month]);
    if (yv && mv && yv >= 1990 && yv <= 2100) {
      dt = makeValidUtcDate(Math.trunc(yv), mv, 1);
    }
  }
  if (!dt && Array.isArray(columns)) {
    for (const col of columns) {
      if (col.isDate && !NON_RECORD_DATE_COL_RE.test(col.label || '')) {
        dt = parseFlexibleDate(cells[col.key]);
        if (dt) break;
      }
    }
  }
  return dt;
}

function extractRowYear(cells, keys, columns = null) {
  if (keys.notif_date) {
    const dt = parseFlexibleDate(cells[keys.notif_date]);
    if (dt) return String(dt.getUTCFullYear());
  }
  if (keys.completn_date) {
    const dt = parseFlexibleDate(cells[keys.completn_date]);
    if (dt) return String(dt.getUTCFullYear());
  }
  if (keys.year && cells[keys.year] !== undefined && cells[keys.year] !== null) {
    const rawY = String(cells[keys.year]).trim();
    if (/^(19|20)\d{2}(\.0+)?$/.test(rawY)) return rawY.slice(0, 4);
  }
  if (Array.isArray(columns)) {
    for (const col of columns) {
      if (col.isDate && !NON_RECORD_DATE_COL_RE.test(col.label || '')) {
        const dt = parseFlexibleDate(cells[col.key]);
        if (dt) return String(dt.getUTCFullYear());
      }
    }
  }
  return null;
}

function formatUtcIsoDate(dt) {
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function parseValidIsoYmd(raw) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw || '').trim());
  if (!m) return '';
  return makeValidUtcDate(+m[1], +m[2], +m[3]) ? `${m[1]}-${m[2]}-${m[3]}` : '';
}

function resolveChartDateFilter(qObj = {}) {
  const presetRaw = String(qObj.chartPreset || 'all').trim();
  const preset = ['all', 'yesterday', 'lastWeek', 'lastMonth', 'lastYear', 'custom'].includes(presetRaw) ? presetRaw : 'all';
  const refRaw = String(qObj.refDate || '').trim();
  const refMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(refRaw);
  const nowUtc = new Date();
  const baseDate = refMatch
    ? makeValidUtcDate(+refMatch[1], +refMatch[2], +refMatch[3]) || new Date(Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate()))
    : new Date(Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate()));

  let exactIso = '';
  let dateFrom = '';
  let dateTo = '';
  let monthNum = null;
  let yearStr = '';
  let summaryLabel = '';

  const dateFromRaw = parseValidIsoYmd(qObj.dateFrom);
  const dateToRaw = parseValidIsoYmd(qObj.dateTo);
  const customDateRaw = parseValidIsoYmd(qObj.customDate);
  const customMonthRaw = String(qObj.customMonth || '').trim();
  const customYearRaw = String(qObj.customYear || '').trim();

  if (preset === 'yesterday') {
    const yest = new Date(baseDate.getTime() - 86400000);
    exactIso = formatUtcIsoDate(yest);
    dateFrom = exactIso;
    dateTo = exactIso;
    summaryLabel = `Date=Yesterday (${exactIso})`;
  } else if (preset === 'lastWeek') {
    const wkStart = new Date(baseDate.getTime() - 7 * 86400000);
    const wkEnd = new Date(baseDate.getTime() - 86400000);
    dateFrom = formatUtcIsoDate(wkStart);
    dateTo = formatUtcIsoDate(wkEnd);
    summaryLabel = `Date=Last Week (${dateFrom} to ${dateTo})`;
  } else if (preset === 'lastMonth') {
    const lm = new Date(Date.UTC(baseDate.getUTCFullYear(), baseDate.getUTCMonth() - 1, 1));
    monthNum = lm.getUTCMonth() + 1;
    yearStr = String(lm.getUTCFullYear());
    summaryLabel = `Date=Last Month (${MONTH_ABBR[monthNum - 1]} ${yearStr})`;
  } else if (preset === 'lastYear') {
    yearStr = String(baseDate.getUTCFullYear() - 1);
    summaryLabel = `Date=Last Year (${yearStr})`;
  } else {
    dateFrom = dateFromRaw || customDateRaw || '';
    dateTo = dateToRaw || (dateFromRaw ? '' : customDateRaw) || '';
    if (dateFrom && dateTo && dateFrom > dateTo) {
      const tmp = dateFrom;
      dateFrom = dateTo;
      dateTo = tmp;
    }
    if (dateFrom && dateTo) {
      if (dateFrom === dateTo) {
        exactIso = dateFrom;
        summaryLabel = `Date=${dateFrom}`;
      } else {
        summaryLabel = `Date=${dateFrom} to ${dateTo}`;
      }
    } else if (dateFrom) {
      summaryLabel = `Date>=${dateFrom}`;
    } else if (dateTo) {
      summaryLabel = `Date<=${dateTo}`;
    } else {
      const parsedMo = parseMonthNum(customMonthRaw);
      if (parsedMo) monthNum = parsedMo;
      if (/^(19|20)\d{2}$/.test(customYearRaw)) yearStr = customYearRaw;
      if (monthNum && yearStr) summaryLabel = `Date=${MONTH_ABBR[monthNum - 1]} ${yearStr}`;
      else if (monthNum) summaryLabel = `Month=${MONTH_ABBR[monthNum - 1]}`;
      else if (yearStr) summaryLabel = `Year=${yearStr}`;
    }
  }

  return {
    active: Boolean(exactIso || dateFrom || dateTo || monthNum || yearStr),
    exactIso,
    dateFrom,
    dateTo,
    monthNum,
    yearStr,
    summaryLabel,
  };
}

function rowMatchesChartDate(cells, keys, columns, dateSpec) {
  if (!dateSpec || !dateSpec.active) return true;
  const dt = extractRowDate(cells, keys, columns);
  if (dateSpec.dateFrom || dateSpec.dateTo) {
    if (!dt) return false;
    const iso = formatUtcIsoDate(dt);
    if (dateSpec.dateFrom && iso < dateSpec.dateFrom) return false;
    if (dateSpec.dateTo && iso > dateSpec.dateTo) return false;
    return true;
  }
  if (dateSpec.exactIso) {
    return Boolean(dt && formatUtcIsoDate(dt) === dateSpec.exactIso);
  }
  if (dateSpec.yearStr) {
    const ry = dt ? String(dt.getUTCFullYear()) : extractRowYear(cells, keys, columns);
    if (ry !== dateSpec.yearStr) return false;
  }
  if (dateSpec.monthNum) {
    let rm = dt ? dt.getUTCMonth() + 1 : null;
    if (!rm && keys.month) rm = parseMonthNum(cells[keys.month]);
    if (rm !== dateSpec.monthNum) return false;
  }
  return true;
}

function applyFiltersAndSort(columns, rows, qObj = {}) {
  const keys = resolveKeys(columns);
  const validCols = new Set(columns.map((c) => c.key));
  const colLabelsMap = Object.fromEntries(columns.map((c) => [c.key, c.label]));
  const colMap = Object.fromEntries(columns.map((c) => [c.key, c]));

  const q = String(qObj.q || '').trim().toLowerCase().slice(0, 200);
  const qTerms = q ? q.split(/\s+/).filter(Boolean) : [];
  let qcol = String(qObj.qcol || 'ALL').trim();
  if (qcol !== 'ALL' && !validCols.has(qcol)) qcol = 'ALL';
  const qmode = String(qObj.qmode || 'contains').trim().toLowerCase() === 'exact' ? 'exact' : 'contains';

  const colFilters = parseColFilters(qObj.filters, columns);
  const area = String(qObj.area || 'ALL').trim();
  const workctr = String(qObj.workctr || 'ALL').trim();
  const priority = String(qObj.priority || 'ALL').trim();
  const status2 = String(qObj.status2 || 'ALL').trim();
  const sla = String(qObj.sla || 'ALL').trim();
  const createdBy = String(qObj.created_by || 'ALL').trim();
  const yearVal = String(qObj.year || 'ALL').trim();
  const chartDateSpec = resolveChartDateFilter(qObj);

  const parts = [];
  if (area !== 'ALL') parts.push(`Area=${area}`);
  if (workctr !== 'ALL') parts.push(`WorkCtr=${workctr}`);
  if (priority !== 'ALL') parts.push(`Priority=${priority}`);
  if (status2 !== 'ALL') parts.push(`Status=${status2}`);
  if (sla !== 'ALL') parts.push(`SLA=${sla}`);
  if (createdBy !== 'ALL') parts.push(`CreatedBy=${createdBy}`);
  if (yearVal && yearVal.toUpperCase() !== 'ALL') parts.push(`Year=${yearVal}`);
  if (chartDateSpec.active && chartDateSpec.summaryLabel) parts.push(chartDateSpec.summaryLabel);
  for (const [fkey, fvals] of Object.entries(colFilters)) {
    const sortedVals = [...fvals].map((v) => (v === BLANK_TOKEN ? '(Blanks)' : v)).sort();
    const shown = sortedVals.slice(0, 4).join(', ');
    const more = sortedVals.length > 4 ? ` +${sortedVals.length - 4}` : '';
    parts.push(`${colLabelsMap[fkey] || fkey}=[${shown}${more}]`);
  }
  if (q) {
    const scope = qcol === 'ALL' ? '' : ` in ${colLabelsMap[qcol] || qcol}`;
    parts.push(`Search${qmode === 'exact' ? '(exact)' : ''}="${q}"${scope}`);
  }

  const hasFilter = parts.length > 0;
  let matched = rows;
  if (hasFilter) {
    matched = rows.filter((r) => {
      const c = r.cells;
      if (area !== 'ALL' && keys.area && String(c[keys.area] ?? '') !== area) return false;
      if (workctr !== 'ALL' && keys.workcenter && String(c[keys.workcenter] ?? '') !== workctr) return false;
      if (priority !== 'ALL' && keys.priority && String(c[keys.priority] ?? '') !== priority) return false;
      if (createdBy !== 'ALL' && keys.created_by && String(c[keys.created_by] ?? '') !== createdBy) return false;
      if (sla !== 'ALL') {
        const [, isOv, isOn] = classifyOutcome(c, keys);
        if (sla === '__ON_TIME__') {
          if (!isOn) return false;
        } else if (sla === '__OVERDUE__') {
          if (!isOv) return false;
        } else if (keys.sla_status && String(c[keys.sla_status] ?? '').toUpperCase() !== sla.toUpperCase()) {
          return false;
        }
      }
      if (status2 !== 'ALL') {
        const [isClosed] = classifyOutcome(c, keys);
        if (status2 === '__OPEN__') {
          if (isClosed) return false;
        } else if (status2 === '__CLOSED__') {
          if (!isClosed) return false;
        } else if (keys.status2 && String(c[keys.status2] ?? '').toLowerCase() !== status2.toLowerCase()) {
          return false;
        }
      }
      if (yearVal && yearVal.toUpperCase() !== 'ALL' && extractRowYear(c, keys, columns) !== yearVal) return false;
      if (chartDateSpec.active && !rowMatchesChartDate(c, keys, columns, chartDateSpec)) return false;
      for (const [fk, allowed] of Object.entries(colFilters)) {
        const txt = cellText(c[fk]);
        if (!allowed.has(txt === '' ? BLANK_TOKEN : txt)) return false;
      }
      if (q) {
        if (qcol !== 'ALL') {
          const txt = cellText(c[qcol]).toLowerCase();
          if (qmode === 'exact' ? txt !== q : !qTerms.every((t) => txt.includes(t))) return false;
        } else if (qmode === 'exact') {
          if (!Object.values(c).some((v) => cellText(v).toLowerCase() === q)) return false;
        } else {
          const blob = Object.values(c).map((v) => cellText(v)).join(' ').toLowerCase();
          if (!qTerms.every((t) => blob.includes(t))) return false;
        }
      }
      return true;
    });
  }

  const sort1 = String(qObj.sort1 || 'ROW_INDEX').trim();
  const dir1 = String(qObj.dir1 || 'asc').trim().toLowerCase() === 'desc' ? 'desc' : 'asc';
  const sort2 = String(qObj.sort2 || 'NONE').trim();
  const dir2 = String(qObj.dir2 || 'asc').trim().toLowerCase() === 'desc' ? 'desc' : 'asc';

  if (sort1 === 'ROW_INDEX' && dir1 === 'asc' && sort2 === 'NONE') {
    return [matched, parts.join(' · ')];
  }

  const compareRowsByKey = (a, b, sKey, sDir) => {
    const desc = sDir === 'desc';
    if (sKey === 'ROW_INDEX') {
      const diff = (a.rowIndex || 0) - (b.rowIndex || 0);
      return desc ? -diff : diff;
    }
    const rawA = a.cells[sKey];
    const rawB = b.cells[sKey];
    const emptyA = rawA === null || rawA === undefined || String(rawA).trim() === '';
    const emptyB = rawB === null || rawB === undefined || String(rawB).trim() === '';
    if (emptyA && emptyB) return 0;
    if (emptyA) return 1;
    if (emptyB) return -1;

    const meta = colMap[sKey];
    if (meta && meta.isDate) {
      const dtA = parseFlexibleDate(rawA);
      const dtB = parseFlexibleDate(rawB);
      if (dtA && dtB) {
        const diff = dtA.getTime() - dtB.getTime();
        if (diff !== 0) return desc ? -diff : diff;
      } else if (dtA || dtB) {
        return dtA ? -1 : 1;
      }
    }
    if ((meta && meta.isNumeric) || typeof rawA === 'number' || typeof rawB === 'number') {
      const numA = toNum(rawA);
      const numB = toNum(rawB);
      if (numA !== null && numB !== null) {
        if (numA !== numB) return desc ? numB - numA : numA - numB;
      }
    }
    const strA = String(rawA).toLowerCase();
    const strB = String(rawB).toLowerCase();
    const cmp = strA < strB ? -1 : strA > strB ? 1 : 0;
    return desc ? -cmp : cmp;
  };

  const sortedRows = [...matched].sort((a, b) => {
    const c1 = compareRowsByKey(a, b, sort1, dir1);
    if (c1 !== 0) return c1;
    if (sort2 && sort2 !== 'NONE') {
      const c2 = compareRowsByKey(a, b, sort2, dir2);
      if (c2 !== 0) return c2;
    }
    return (a.rowIndex || 0) - (b.rowIndex || 0);
  });

  const summaryParts = [...parts];
  if (sort1 !== 'ROW_INDEX' || dir1 !== 'asc') {
    const label1 = colMap[sort1]?.label || sort1;
    summaryParts.push(`Sort: ${label1} (${dir1.toUpperCase()})`);
  }
  return [sortedRows, summaryParts.join(' · ')];
}

function buildPivot(rows, rowKey, colKey, keys, rowLabel, colLabel, metricMode = 'count') {
  const isAvg = metricMode !== 'count';
  const metricLabel = metricMode === 'count' ? 'Count' : metricMode === 'avgElapsed' ? 'Avg Elapsed (d)' : 'Avg Request Age (d)';
  if (!rowKey || !rows.length) {
    return {
      rowLabel,
      colLabel,
      metricLabel,
      isAverageMetric: isAvg,
      colValues: isAvg ? ['Total'] : [],
      rows: [],
      colTotals: {},
      grandTotal: 0,
    };
  }
  const colFreq = new Map();
  const colMetricSum = new Map();
  const colMetricCnt = new Map();
  const grouped = new Map();
  let grandMSum = 0;
  let grandMCnt = 0;

  for (const r of rows) {
    const cells = r.cells;
    const rv = String(cells[rowKey] || '(Blank)').trim() || '(Blank)';
    const cvRaw = colKey ? String(cells[colKey] || '').trim() : 'Total';
    const cv = colKey ? cvRaw || '(Blank)' : 'Total';
    colFreq.set(cv, (colFreq.get(cv) || 0) + 1);
    if (!grouped.has(rv)) {
      grouped.set(rv, {
        counts: {},
        mSum: {},
        mCnt: {},
        rowMSum: 0,
        rowMCnt: 0,
        total: 0,
        overdue: 0,
        elSum: 0,
        elCnt: 0,
      });
    }
    const g = grouped.get(rv);
    g.counts[cv] = (g.counts[cv] || 0) + 1;
    g.total += 1;
    const [, isOv] = classifyOutcome(cells, keys);
    if (isOv) g.overdue += 1;
    const el = keys.elapsed ? toNum(cells[keys.elapsed]) : null;
    if (el !== null) {
      g.elSum += el;
      g.elCnt += 1;
    }
    const ageVal = keys.request_age ? toNum(cells[keys.request_age]) : null;
    const mVal = metricMode === 'avgElapsed' ? el : metricMode === 'avgAge' ? ageVal : 1.0;
    if (mVal !== null) {
      g.mSum[cv] = (g.mSum[cv] || 0) + mVal;
      g.mCnt[cv] = (g.mCnt[cv] || 0) + 1;
      g.rowMSum += mVal;
      g.rowMCnt += 1;
      colMetricSum.set(cv, (colMetricSum.get(cv) || 0) + mVal);
      colMetricCnt.set(cv, (colMetricCnt.get(cv) || 0) + 1);
      grandMSum += mVal;
      grandMCnt += 1;
    }
  }

  const sortedCols = [...colFreq.entries()]
    .sort((a, b) => (a[0] === '(Blank)' ? 1 : 0) - (b[0] === '(Blank)' ? 1 : 0) || b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k]) => k);
  const topCols = sortedCols.length > 8 ? sortedCols.slice(0, 7) : sortedCols;
  const hasOtherCols = sortedCols.length > 8;
  const colValues = hasOtherCols ? [...topCols, 'Other Columns'] : topCols;
  const overflowCols = hasOtherCols ? sortedCols.slice(7) : [];

  const sortedGroups = [...grouped.entries()].sort((a, b) => b[1].total - a[1].total || a[0].localeCompare(b[0]));
  let topGroups = sortedGroups;
  if (sortedGroups.length > 40) {
    topGroups = sortedGroups.slice(0, 39);
    const otherG = { counts: {}, mSum: {}, mCnt: {}, rowMSum: 0, rowMCnt: 0, total: 0, overdue: 0, elSum: 0, elCnt: 0 };
    for (const [, g] of sortedGroups.slice(39)) {
      otherG.total += g.total;
      otherG.overdue += g.overdue;
      otherG.elSum += g.elSum;
      otherG.elCnt += g.elCnt;
      otherG.rowMSum += g.rowMSum;
      otherG.rowMCnt += g.rowMCnt;
      for (const [ck, cnt] of Object.entries(g.counts)) otherG.counts[ck] = (otherG.counts[ck] || 0) + cnt;
      for (const [ck, ms] of Object.entries(g.mSum)) otherG.mSum[ck] = (otherG.mSum[ck] || 0) + ms;
      for (const [ck, mc] of Object.entries(g.mCnt)) otherG.mCnt[ck] = (otherG.mCnt[ck] || 0) + mc;
    }
    topGroups.push([`Other (${sortedGroups.length - 39} groups)`, otherG]);
  }

  const grandTotal = isAvg ? (grandMCnt ? Math.round((grandMSum / grandMCnt) * 10) / 10 : 0) : rows.length;
  const colTotals = Object.fromEntries(colValues.map((cv) => [cv, 0]));
  const pivotRows = topGroups.map(([rv, g]) => {
    const rowCells = {};
    for (const cv of colValues) {
      if (cv === 'Other Columns') {
        if (isAvg) {
          const ms = overflowCols.reduce((acc, oc) => acc + (g.mSum[oc] || 0), 0);
          const mc = overflowCols.reduce((acc, oc) => acc + (g.mCnt[oc] || 0), 0);
          rowCells[cv] = mc ? Math.round((ms / mc) * 10) / 10 : 0;
        } else {
          rowCells[cv] = overflowCols.reduce((acc, oc) => acc + (g.counts[oc] || 0), 0);
          colTotals[cv] += rowCells[cv];
        }
      } else if (isAvg) {
        const mc = g.mCnt[cv] || 0;
        rowCells[cv] = mc ? Math.round(((g.mSum[cv] || 0) / mc) * 10) / 10 : 0;
      } else {
        rowCells[cv] = g.counts[cv] || 0;
        colTotals[cv] += rowCells[cv];
      }
    }
    const rowTotalVal = isAvg ? (g.rowMCnt ? Math.round((g.rowMSum / g.rowMCnt) * 10) / 10 : 0) : g.total;
    return {
      rowValue: rv,
      cells: rowCells,
      total: rowTotalVal,
      sharePct: rows.length ? Math.round((g.total / rows.length) * 1000) / 10 : 0,
      overdueCount: g.overdue,
      overdueRate: g.total ? Math.round((g.overdue / g.total) * 1000) / 10 : 0,
      avgElapsed: g.elCnt ? Math.round((g.elSum / g.elCnt) * 10) / 10 : 0,
    };
  });

  if (isAvg) {
    for (const cv of colValues) {
      if (cv === 'Other Columns') {
        const ms = overflowCols.reduce((acc, oc) => acc + (colMetricSum.get(oc) || 0), 0);
        const mc = overflowCols.reduce((acc, oc) => acc + (colMetricCnt.get(oc) || 0), 0);
        colTotals[cv] = mc ? Math.round((ms / mc) * 10) / 10 : 0;
      } else {
        const mc = colMetricCnt.get(cv) || 0;
        colTotals[cv] = mc ? Math.round(((colMetricSum.get(cv) || 0) / mc) * 10) / 10 : 0;
      }
    }
  }
  return { rowLabel, colLabel, metricLabel, isAverageMetric: isAvg, colValues, rows: pivotRows, colTotals, grandTotal };
}

function aggregateBarEntries(mapObj, maxBars = 15) {
  const sorted = [...mapObj.entries()].sort((a, b) => b[1].total - a[1].total || a[0].localeCompare(b[0]));
  const keep = sorted.length > maxBars ? sorted.slice(0, maxBars - 1) : sorted;
  const out = keep.map(([name, v]) => ({
    name,
    ...v,
    compliancePct: v.onTime + v.overdue ? Math.round((v.onTime / (v.onTime + v.overdue)) * 1000) / 10 : 0,
  }));
  if (sorted.length > maxBars) {
    const rest = sorted.slice(maxBars - 1);
    const agg = { total: 0, onTime: 0, overdue: 0, other: 0 };
    for (const [, v] of rest) {
      agg.total += v.total;
      agg.onTime += v.onTime;
      agg.overdue += v.overdue;
      agg.other += v.other;
    }
    const denom = agg.onTime + agg.overdue;
    out.push({
      name: `Other (${rest.length})`,
      ...agg,
      compliancePct: denom ? Math.round((agg.onTime / denom) * 1000) / 10 : 0,
    });
  }
  return out;
}

function summarizeDimensionStat(rows, colKey, fallbackLabel, columns) {
  const colMeta = colKey ? columns.find((c) => c.key === colKey) : null;
  const label = colMeta?.label || fallbackLabel;
  if (!colKey) {
    return {
      found: false,
      columnLabel: label,
      totalRows: rows.length,
      populatedCount: 0,
      blankCount: rows.length,
      distinctCount: 0,
      breakdown: [],
    };
  }
  const counts = new Map();
  let populatedCount = 0;
  let blankCount = 0;
  for (const r of rows) {
    const txt = cellText(r.cells[colKey]);
    if (!txt) {
      blankCount++;
    } else {
      populatedCount++;
      counts.set(txt, (counts.get(txt) || 0) + 1);
    }
  }
  const breakdown = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8)
    .map(([name, count]) => ({
      name,
      count,
      pct: rows.length ? Math.round((count / rows.length) * 1000) / 10 : 0,
    }));
  return {
    found: true,
    columnLabel: label,
    totalRows: rows.length,
    populatedCount,
    blankCount,
    distinctCount: counts.size,
    breakdown,
  };
}

function computeAnalytics(columns, allRows, yearFilter = 'ALL', totalWorkbookRows = null, allRowsForYears = null) {
  const keys = resolveKeys(columns);
  const yf = String(yearFilter || 'ALL').trim();
  const isAllYears = !yf || yf.toUpperCase() === 'ALL';
  const yearSet = new Set();
  const yearSource = allRowsForYears || allRows;
  for (const r of yearSource) {
    const yr = extractRowYear(r.cells, keys, columns);
    if (yr) yearSet.add(yr);
  }
  const availableYears = [...yearSet].sort((a, b) => b.localeCompare(a));

  const rows = isAllYears
    ? allRows
    : allRows.filter((r) => extractRowYear(r.cells, keys, columns) === yf);

  let closedCount = 0;
  let overdueCount = 0;
  let onTimeCount = 0;
  let elSum = 0;
  let elCnt = 0;
  let openAgeSum = 0;
  let openAgeCnt = 0;
  let allAgeSum = 0;
  let allAgeCnt = 0;
  let rowsWithoutDateCount = 0;

  const daily = new Map();
  const weekly = new Map();
  const monthly = new Map();
  const wcBars = new Map();
  const companyBars = new Map();
  const compKey = keys.company || keys.workcenter || keys.area;
  const multiYear = availableYears.length > 1 && isAllYears;
  const nowUtc = Date.now();

  for (const r of rows) {
    const c = r.cells;
    const [isClosed, isOv, isOn] = classifyOutcome(c, keys);
    if (isClosed) closedCount++;
    if (isOv) overdueCount++;
    else if (isOn) onTimeCount++;

    let el = keys.elapsed ? toNum(c[keys.elapsed]) : null;
    if (el !== null && (el < 0 || el > 3650)) el = null;
    if (el === null && isClosed && keys.notif_date && keys.completn_date) {
      const nd = parseFlexibleDate(c[keys.notif_date]);
      const cd = parseFlexibleDate(c[keys.completn_date]);
      if (nd && cd) {
        const diff = (cd.getTime() - nd.getTime()) / 86400000;
        if (diff >= 0 && diff <= 3650) el = diff;
      }
    }
    if (el !== null) {
      elSum += el;
      elCnt++;
    }

    let age = keys.request_age ? toNum(c[keys.request_age]) : null;
    if (age !== null && (age < 0 || age > 3650)) age = null;
    if (!isClosed) {
      if (age === null && keys.notif_date) {
        const nd = parseFlexibleDate(c[keys.notif_date]);
        if (nd) {
          const diff = (nowUtc - nd.getTime()) / 86400000;
          if (diff >= 0 && diff <= 3650) age = diff;
        }
      }
      if (age !== null) {
        openAgeSum += age;
        openAgeCnt++;
      }
    } else if (age !== null && age <= 1500) {
      allAgeSum += age;
      allAgeCnt++;
    }

    if (keys.workcenter) {
      const w = String(c[keys.workcenter] || '(Blank)').trim() || '(Blank)';
      if (!wcBars.has(w)) wcBars.set(w, { total: 0, onTime: 0, overdue: 0, other: 0 });
      const b = wcBars.get(w);
      b.total++;
      if (isOv) b.overdue++;
      else if (isOn) b.onTime++;
      else b.other++;
    }

    if (compKey) {
      const compName = String(c[compKey] || '(Blank)').trim() || '(Blank)';
      if (!companyBars.has(compName)) companyBars.set(compName, { total: 0, onTime: 0, overdue: 0, other: 0 });
      const cb = companyBars.get(compName);
      cb.total++;
      if (isOv) cb.overdue++;
      else if (isOn) cb.onTime++;
      else cb.other++;
    }

    const dt = extractRowDate(c, keys, columns);
    if (!dt) {
      rowsWithoutDateCount++;
    } else {
      const y = dt.getUTCFullYear();
      const m = dt.getUTCMonth();
      const d = dt.getUTCDate();
      const dKey = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const dLabel = multiYear ? `${MONTH_ABBR[m]} ${String(d).padStart(2, '0')}, '${String(y).slice(-2)}` : `${MONTH_ABBR[m]} ${String(d).padStart(2, '0')}`;
      if (!daily.has(dKey)) daily.set(dKey, { label: dLabel, total: 0, closed: 0, overdue: 0, onTime: 0, elSum: 0, elCnt: 0 });
      const de = daily.get(dKey);
      de.total++;
      if (isClosed) de.closed++;
      if (isOv) de.overdue++;
      else if (isOn) de.onTime++;
      if (el !== null) {
        de.elSum += el;
        de.elCnt++;
      }

      const mKey = `${y}-${String(m + 1).padStart(2, '0')}`;
      const mLabel = `${MONTH_ABBR[m]} ${y}`;
      if (!monthly.has(mKey)) monthly.set(mKey, { label: mLabel, total: 0, closed: 0, overdue: 0, onTime: 0, elSum: 0, elCnt: 0 });
      const me = monthly.get(mKey);
      me.total++;
      if (isClosed) me.closed++;
      if (isOv) me.overdue++;
      else if (isOn) me.onTime++;
      if (el !== null) {
        me.elSum += el;
        me.elCnt++;
      }

      const { isoYear, isoWeek, monday } = getIsoWeekInfo(dt);
      const wKey = `${isoYear}-W${String(isoWeek).padStart(2, '0')}`;
      const monAbbr = MONTH_ABBR[monday.getUTCMonth()];
      const monDay = String(monday.getUTCDate()).padStart(2, '0');
      const wLabel = multiYear ? `W${String(isoWeek).padStart(2, '0')} '${String(isoYear).slice(-2)} (${monAbbr} ${monDay})` : `W${String(isoWeek).padStart(2, '0')} (${monAbbr} ${monDay})`;
      if (!weekly.has(wKey)) weekly.set(wKey, { label: wLabel, total: 0, closed: 0, overdue: 0, onTime: 0, elSum: 0, elCnt: 0 });
      const we = weekly.get(wKey);
      we.total++;
      if (isClosed) we.closed++;
      if (isOv) we.overdue++;
      else if (isOn) we.onTime++;
      if (el !== null) {
        we.elSum += el;
        we.elCnt++;
      }
    }
  }

  function finalizeSeries(bucket) {
    return [...bucket.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([key, v]) => {
        const denom = v.onTime + v.overdue;
        return {
          key,
          label: v.label,
          total: v.total,
          closed: v.closed,
          overdue: v.overdue,
          onTime: v.onTime,
          slaCompliancePct: denom ? Math.round((v.onTime / denom) * 1000) / 10 : 0,
          avgElapsed: v.elCnt ? Math.round((v.elSum / v.elCnt) * 10) / 10 : 0,
        };
      });
  }

  const slaDenom = onTimeCount + overdueCount;
  const wcBarsList = aggregateBarEntries(wcBars, 15);
  const companyBarsList = aggregateBarEntries(companyBars, 15);
  const compColLabel = columns.find((c) => c.key === compKey)?.label || 'Company / Entity';
  const openCount = rows.length - closedCount;
  const computedAvgAge =
    openAgeCnt > 0
      ? Math.round((openAgeSum / openAgeCnt) * 10) / 10
      : openCount === 0
      ? allAgeCnt > 0
        ? Math.round((allAgeSum / allAgeCnt) * 10) / 10
        : elCnt > 0
        ? Math.round((elSum / elCnt) * 10) / 10
        : 0
      : 0;

  const headerStats = {
    location: summarizeDimensionStat(rows, keys.location, 'Location', columns),
    area: summarizeDimensionStat(rows, keys.area, 'Area', columns),
    status: summarizeDimensionStat(rows, keys.status2, 'Status', columns),
    mainWorkCenter: summarizeDimensionStat(rows, keys.workcenter, 'Main Work Center', columns),
  };

  return {
    totalRows: totalWorkbookRows ?? allRows.length,
    filteredRows: rows.length,
    rowsWithoutDateCount,
    closedCount,
    openCount,
    overdueCount,
    onTimeCount,
    slaCompliancePct: slaDenom ? Math.round((onTimeCount / slaDenom) * 1000) / 10 : 0,
    avgElapsedDays: elCnt ? Math.round((elSum / elCnt) * 10) / 10 : 0,
    avgRequestAge: computedAvgAge,
    availableYears,
    headerStats,
    dailySeries: finalizeSeries(daily),
    monthlySeries: finalizeSeries(monthly),
    weeklySeries: finalizeSeries(weekly),
    workCenterBars: wcBarsList,
    companyBreakdown: companyBarsList,
    companyColumnLabel: compColLabel,
    workCenterPivot: buildPivot(rows, keys.workcenter, keys.sla_status, keys, 'Main WorkCtr', 'SLA Status'),
    prioritySlaPivot: buildPivot(rows, keys.priority, keys.sla_status, keys, 'Priority', 'SLA Status'),
    priorityAgeingPivot: buildPivot(rows, keys.priority, keys.ageing, keys, 'Priority', 'Ageing'),
    plannerCodingPivot: buildPivot(rows, keys.planner, keys.coding, keys, 'Planner group', 'Coding code txt'),
  };
}

// ---- Dashboard & Batch routes ----
app.get('/api/dashboard', (req, res) => {
  const records = getDb().prepare('SELECT * FROM report_batches WHERE is_confirmed = 1 ORDER BY id DESC').all();
  const seen = new Set();
  const unique = [];
  for (const r of records) {
    const sig = `${r.file_name.trim().toLowerCase()}|${r.sheet_name.trim().toLowerCase()}|${r.row_count}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    unique.push(r);
  }
  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);
  const weekCutoff = new Date(now.getTime() - 6 * 86400000).toISOString().slice(0, 10);
  const monthCutoff = new Date(now.getTime() - 29 * 86400000).toISOString().slice(0, 10);
  const todayBatches = unique.filter((r) => r.uploaded_at.slice(0, 10) === todayStr);
  const weekBatches = unique.filter((r) => r.uploaded_at.slice(0, 10) >= weekCutoff);
  const monthBatches = unique.filter((r) => r.uploaded_at.slice(0, 10) >= monthCutoff);

  const allSummary = { total: 0, closed: 0, open: 0, onTime: 0, overdue: 0 };
  const batchComparisons = [];
  unique.forEach((r, idx) => {
    const cols = JSON.parse(r.columns_json);
    const keys = resolveKeys(cols);
    const rows = deserializeRows(r);
    let cl = 0;
    let ov = 0;
    let on = 0;
    for (const item of rows) {
      const [c, o, ot] = classifyOutcome(item.cells, keys);
      if (c) cl++;
      if (o) ov++;
      else if (ot) on++;
    }
    const op = Math.max(0, r.row_count - cl);
    allSummary.total += r.row_count;
    allSummary.closed += cl;
    allSummary.open += op;
    allSummary.onTime += on;
    allSummary.overdue += ov;
    if (idx < 10) {
      batchComparisons.push({ id: r.id, name: path.parse(r.file_name).name, total: r.row_count, closed: cl, open: op, onTime: on, overdue: ov });
    }
  });

  res.json({
    todayCount: todayBatches.length,
    todayRows: todayBatches.reduce((s, r) => s + r.row_count, 0),
    weekCount: weekBatches.length,
    weekRows: weekBatches.reduce((s, r) => s + r.row_count, 0),
    monthCount: monthBatches.length,
    monthRows: monthBatches.reduce((s, r) => s + r.row_count, 0),
    allSummary,
    batchComparisons,
    recentBatches: unique.slice(0, 50).map((r) => ({
      id: r.id,
      fileName: r.file_name,
      sheetName: r.sheet_name,
      uploadedAt: r.uploaded_at,
      rowCount: r.row_count,
      columnCount: r.column_count,
    })),
  });
});

app.get('/api/batches/diff', (req, res) => {
  const baseId = Number(req.query.base || 0);
  const targetId = Number(req.query.target || 0);
  if (!baseId || !targetId) return res.status(400).json({ error: 'Both base and target batch IDs are required.' });
  const d = getDb();
  const baseRec = d.prepare('SELECT * FROM report_batches WHERE id = ?').get(baseId);
  const targRec = d.prepare('SELECT * FROM report_batches WHERE id = ?').get(targetId);
  if (!baseRec || !targRec) return res.status(404).json({ error: 'Selected batch not found.' });

  const baseCols = JSON.parse(baseRec.columns_json);
  const targCols = JSON.parse(targRec.columns_json);
  const baseRows = deserializeRows(baseRec);
  const targRows = deserializeRows(targRec);
  const baseAn = computeAnalytics(baseCols, baseRows, 'ALL');
  const targAn = computeAnalytics(targCols, targRows, 'ALL');
  const baseKeys = resolveKeys(baseCols);
  const targKeys = resolveKeys(targCols);
  const hasNotif = Boolean(baseKeys.notification && targKeys.notification);
  let added = 0;
  let removed = 0;
  let newlyClosed = 0;
  let newlyOverdue = 0;
  let unchanged = 0;
  if (hasNotif) {
    const baseMap = new Map();
    for (const r of baseRows) {
      const nid = String(r.cells[baseKeys.notification] || '').trim();
      if (!nid) continue;
      const [c, ov] = classifyOutcome(r.cells, baseKeys);
      baseMap.set(nid, [c, ov]);
    }
    const seen = new Set();
    for (const r of targRows) {
      const nid = String(r.cells[targKeys.notification] || '').trim();
      if (!nid) continue;
      seen.add(nid);
      const [c, ov] = classifyOutcome(r.cells, targKeys);
      const prev = baseMap.get(nid);
      if (!prev) added++;
      else {
        if (!prev[0] && c) newlyClosed++;
        if (!prev[1] && ov) newlyOverdue++;
        if (prev[0] === c && prev[1] === ov) unchanged++;
      }
    }
    for (const nid of baseMap.keys()) if (!seen.has(nid)) removed++;
  }

  const baseWc = Object.fromEntries(baseAn.workCenterBars.map((w) => [w.name, w]));
  const targWc = Object.fromEntries(targAn.workCenterBars.map((w) => [w.name, w]));
  const wcNames = [...new Set([...Object.keys(baseWc), ...Object.keys(targWc)])].slice(0, 12);
  const workCenterDiffs = wcNames.map((name) => {
    const b = baseWc[name] || {};
    const t = targWc[name] || {};
    return {
      name,
      baselineTotal: b.total || 0,
      targetTotal: t.total || 0,
      deltaTotal: (t.total || 0) - (b.total || 0),
      baselineOverdue: b.overdue || 0,
      targetOverdue: t.overdue || 0,
      deltaOverdue: (t.overdue || 0) - (b.overdue || 0),
      baselineCompliancePct: b.compliancePct || 0,
      targetCompliancePct: t.compliancePct || 0,
      deltaCompliancePct: Math.round(((t.compliancePct || 0) - (b.compliancePct || 0)) * 10) / 10,
    };
  });

  res.json({
    baselineFileName: baseRec.file_name,
    targetFileName: targRec.file_name,
    baselineTotal: baseAn.totalRows,
    targetTotal: targAn.totalRows,
    deltaTotal: targAn.totalRows - baseAn.totalRows,
    baselineClosed: baseAn.closedCount,
    targetClosed: targAn.closedCount,
    deltaClosed: targAn.closedCount - baseAn.closedCount,
    baselineOpen: baseAn.openCount,
    targetOpen: targAn.openCount,
    deltaOpen: targAn.openCount - baseAn.openCount,
    baselineOverdue: baseAn.overdueCount,
    targetOverdue: targAn.overdueCount,
    deltaOverdue: targAn.overdueCount - baseAn.overdueCount,
    baselineCompliancePct: baseAn.slaCompliancePct,
    targetCompliancePct: targAn.slaCompliancePct,
    deltaCompliancePct: Math.round((targAn.slaCompliancePct - baseAn.slaCompliancePct) * 10) / 10,
    hasNotificationIds: hasNotif,
    addedNotifications: added,
    removedNotifications: removed,
    newlyClosedCount: newlyClosed,
    newlyOverdueCount: newlyOverdue,
    unchangedCount: unchanged,
    workCenterDiffs,
  });
});

app.get('/api/batches', (req, res) => {
  const includeId = Number(req.query.include_id || 0);
  const d = getDb();
  const records = includeId
    ? d.prepare('SELECT id, file_name, sheet_name, uploaded_at, row_count, column_count, columns_json, is_confirmed FROM report_batches WHERE is_confirmed = 1 OR id = ? ORDER BY id DESC').all(includeId)
    : d.prepare('SELECT id, file_name, sheet_name, uploaded_at, row_count, column_count, columns_json, is_confirmed FROM report_batches WHERE is_confirmed = 1 ORDER BY id DESC').all();
  res.json(records.map((r) => ({
    id: r.id,
    fileName: r.file_name,
    sheetName: r.sheet_name,
    uploadedAt: r.uploaded_at,
    rowCount: r.row_count,
    columnCount: r.column_count,
    isConfirmed: Boolean(r.is_confirmed),
    columns: JSON.parse(r.columns_json),
  })));
});

app.post('/api/batches/:id/confirm', (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid batch ID' });
  const d = getDb();
  const rec = d.prepare('SELECT file_name, sheet_name, row_count FROM report_batches WHERE id = ?').get(id);
  if (!rec) return res.status(404).json({ error: 'Batch not found' });
  d.prepare('UPDATE report_batches SET is_confirmed = 1 WHERE id = ?').run(id);
  res.json({ id, isConfirmed: true });
});

app.delete('/api/batches/:id', (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid batch ID' });
  const d = getDb();
  d.prepare('DELETE FROM report_batches WHERE id = ?').run(id);
  d.prepare('DELETE FROM batch_filter_states WHERE batch_id = ?').run(id);
  res.json({ deleted: id });
});

app.get('/api/batches/:id/rows', (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid batch ID' });
  const rec = getDb().prepare('SELECT * FROM report_batches WHERE id = ?').get(id);
  if (!rec) return res.status(404).json({ error: 'Batch not found' });
  const allRows = deserializeRows(rec);
  const columns = JSON.parse(rec.columns_json);
  const category = String(req.query.category || 'all').trim().toLowerCase();
  const page = Math.max(1, Number(req.query.page || 1));
  const pageSize = minMax(50, 2000, Number(req.query.page_size || 500));
  const [filtered, filterSummary] = applyFiltersAndSort(columns, allRows, req.query);
  const start = (page - 1) * pageSize;
  const visibleCols = category === 'all' ? columns : columns.filter((c) => c.category === category);
  res.json({
    batchId: id,
    totalRows: allRows.length,
    filteredRows: filtered.length,
    filterSummary,
    filterOptions: { areas: [], workCenters: [], priorities: [], slaStatuses: [], statuses: [], createdByList: [] },
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(filtered.length / pageSize)),
    columns: visibleCols,
    allColumns: columns,
    rows: filtered.slice(start, start + pageSize),
  });
});

function minMax(min, max, val) {
  return Math.min(max, Math.max(min, Number.isFinite(val) ? val : min));
}

app.get('/api/batches/:id/category-values', (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid batch ID' });
  const rec = getDb().prepare('SELECT * FROM report_batches WHERE id = ?').get(id);
  if (!rec) return res.status(404).json({ error: 'Batch not found' });
  const columns = JSON.parse(rec.columns_json);
  const key = String(req.query.key || '').trim();
  const col = columns.find((c) => c.key === key);
  if (!col) return res.status(400).json({ error: 'Unknown column' });

  const otherFilters = parseColFilters(req.query.filters, columns);
  delete otherFilters[key];
  const serializedOther = Object.keys(otherFilters).length
    ? JSON.stringify(Object.fromEntries(Object.entries(otherFilters).map(([k, s]) => [k, [...s].sort()])))
    : '';
  const args = { ...req.query, filters: serializedOther, sort1: 'ROW_INDEX', dir1: 'asc', sort2: 'NONE' };
  const [rows] = applyFiltersAndSort(columns, deserializeRows(rec), args);

  const counts = new Map();
  for (const r of rows) {
    const txt = cellText(r.cells[key]);
    const token = txt === '' ? BLANK_TOKEN : txt;
    counts.set(token, (counts.get(token) || 0) + 1);
  }
  const ordered = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].toLowerCase().localeCompare(b[0].toLowerCase()))
    .slice(0, 300);
  res.json({
    key,
    label: col.label,
    totalRowsInScope: rows.length,
    distinct: counts.size,
    truncated: counts.size > 300,
    values: ordered.map(([v, c]) => ({ value: v, label: v === BLANK_TOKEN ? '(Blanks)' : v, count: c })),
  });
});

app.get('/api/batches/:id/analytics', (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid batch ID' });
  const rec = getDb().prepare('SELECT * FROM report_batches WHERE id = ?').get(id);
  if (!rec) return res.status(404).json({ error: 'Batch not found' });
  const columns = JSON.parse(rec.columns_json);
  const allRows = deserializeRows(rec);
  const [filtered] = applyFiltersAndSort(columns, allRows, { ...req.query, year: 'ALL' });
  const yf = String(req.query.year || 'ALL').trim() || 'ALL';
  res.json(computeAnalytics(columns, filtered, yf, allRows.length, allRows));
});

app.get('/api/batches/:id/custom-pivot', (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid batch ID' });
  const rec = getDb().prepare('SELECT * FROM report_batches WHERE id = ?').get(id);
  if (!rec) return res.status(404).json({ error: 'Batch not found' });
  const columns = JSON.parse(rec.columns_json);
  const allRows = deserializeRows(rec);
  const [rows] = applyFiltersAndSort(columns, allRows, req.query);
  const keys = resolveKeys(columns);
  const rowKey = String(req.query.rowKey || columns[0]?.key || '');
  const colKey = String(req.query.colKey || columns[1]?.key || '');
  const labels = Object.fromEntries(columns.map((c) => [c.key, c.label]));
  res.json(buildPivot(rows, rowKey, colKey, keys, labels[rowKey] || rowKey, labels[colKey] || colKey, String(req.query.metric || 'count')));
});

function sanitizeFilterStatePayload(rawState) {
  const raw = rawState && typeof rawState === 'object' ? rawState : {};
  const cleanFilters = {};
  if (raw.filters && typeof raw.filters === 'object' && !Array.isArray(raw.filters)) {
    for (const [k, vals] of Object.entries(raw.filters).slice(0, MAX_FILTER_COLS)) {
      if (typeof k === 'string' && Array.isArray(vals) && vals.length) {
        cleanFilters[k.slice(0, 120)] = vals.slice(0, MAX_FILTER_VALUES).map((v) => String(v).slice(0, 500));
      }
    }
  }
  const cleanSort = [];
  if (Array.isArray(raw.sort)) {
    for (const s of raw.sort.slice(0, 2)) {
      if (s && typeof s === 'object' && s.key) {
        cleanSort.push({ key: String(s.key).slice(0, 120), dir: String(s.dir || 'asc').toLowerCase() === 'desc' ? 'desc' : 'asc' });
      }
    }
  }
  let cleanVisibleCols = null;
  if (Array.isArray(raw.visibleCols)) {
    const seenVis = new Set();
    cleanVisibleCols = [];
    for (const c of raw.visibleCols.slice(0, 200)) {
      const k = String(c || '').trim().slice(0, 120);
      if (k && !seenVis.has(k)) {
        seenVis.add(k);
        cleanVisibleCols.push(k);
      }
    }
  }
  return {
    filters: cleanFilters,
    sort: cleanSort,
    group: 'all',
    scope: String(raw.scope || 'ALL').slice(0, 120),
    exact: Boolean(raw.exact),
    q: String(raw.q || '').slice(0, 200),
    year: String(raw.year || 'ALL').slice(0, 16),
    chartPreset: String(raw.chartPreset || 'all').slice(0, 20),
    dateFrom: String(raw.dateFrom || '').slice(0, 16),
    dateTo: String(raw.dateTo || '').slice(0, 16),
    customDate: String(raw.customDate || '').slice(0, 16),
    customMonth: String(raw.customMonth || '').slice(0, 16),
    customYear: String(raw.customYear || '').slice(0, 16),
    visibleCols: cleanVisibleCols,
  };
}

app.get('/api/batches/:id/filter-state', (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid batch ID' });
  const d = getDb();
  const rec = d.prepare('SELECT id FROM report_batches WHERE id = ?').get(id);
  if (!rec) return res.status(404).json({ error: 'Batch not found' });
  const row = d.prepare('SELECT state_json, updated_at FROM batch_filter_states WHERE batch_id = ?').get(id);
  if (!row) return res.json({ batchId: id, state: null });
  let parsed = null;
  try {
    parsed = JSON.parse(row.state_json);
  } catch {
    parsed = null;
  }
  res.json({ batchId: id, state: parsed, updatedAt: row.updated_at });
});

app.post('/api/batches/:id/filter-state', (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid batch ID' });
  const d = getDb();
  const rec = d.prepare('SELECT id FROM report_batches WHERE id = ?').get(id);
  if (!rec) return res.status(404).json({ error: 'Batch not found' });
  const body = req.body || {};
  const stateObj = sanitizeFilterStatePayload(body.state !== undefined ? body.state : body);
  const now = new Date().toISOString();
  d.prepare(`
    INSERT INTO batch_filter_states (batch_id, state_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(batch_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at
  `).run(id, JSON.stringify(stateObj), now);
  res.json({ batchId: id, state: stateObj, updatedAt: now });
});

app.delete('/api/batches/:id/filter-state', (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid batch ID' });
  getDb().prepare('DELETE FROM batch_filter_states WHERE batch_id = ?').run(id);
  res.json({ batchId: id, cleared: true });
});

app.get('/api/filter-presets', (req, res) => {
  const rows = getDb().prepare('SELECT id, name, batch_id, state_json, created_at, updated_at FROM saved_filter_presets ORDER BY updated_at DESC').all();
  res.json(
    rows.map((r) => {
      let st = sanitizeFilterStatePayload({});
      try {
        st = JSON.parse(r.state_json);
      } catch {
        // fallback empty state
      }
      return { id: r.id, name: r.name, batchId: r.batch_id, state: st, createdAt: r.created_at, updatedAt: r.updated_at };
    }),
  );
});

app.post('/api/filter-presets', (req, res) => {
  const body = req.body || {};
  const name = String(body.name || '').trim().slice(0, 100);
  if (!name) return res.status(400).json({ error: 'Please provide a name for this filter preset.' });
  const id = String(body.id || '').trim() || `flt_${crypto.randomBytes(6).toString('hex')}`;
  const batchId = Number(body.batchId || 0) || 0;
  const stateObj = sanitizeFilterStatePayload(body.state || {});
  const now = new Date().toISOString();
  const d = getDb();
  const existing = d.prepare('SELECT created_at FROM saved_filter_presets WHERE id = ?').get(id);
  const createdAt = existing ? existing.created_at : now;
  d.prepare(`
    INSERT INTO saved_filter_presets (id, name, batch_id, state_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, batch_id = excluded.batch_id, state_json = excluded.state_json, updated_at = excluded.updated_at
  `).run(id, name, batchId, JSON.stringify(stateObj), createdAt, now);
  res.status(201).json({ id, name, batchId, state: stateObj, createdAt, updatedAt: now });
});

app.delete('/api/filter-presets/:presetId', (req, res) => {
  const presetId = String(req.params.presetId || '').trim();
  getDb().prepare('DELETE FROM saved_filter_presets WHERE id = ?').run(presetId);
  res.json({ deleted: presetId });
});

function resolveExportColumns(columns, query) {
  const rawCols = String(query?.cols || '').trim();
  if (rawCols) {
    const wanted = rawCols.split(',').map((s) => s.trim()).filter(Boolean);
    if (wanted.length) {
      const wantedSet = new Set(wanted);
      const matched = columns.filter((c) => wantedSet.has(c.key));
      if (matched.length) return matched;
    }
  }
  const category = String(query?.category || 'all').trim();
  if (category && category !== 'all') {
    const catCols = columns.filter((c) => c.category === category);
    if (catCols.length) return catCols;
  }
  return columns;
}

app.get('/api/batches/:id/export/excel', (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid batch ID' });
  const rec = getDb().prepare('SELECT * FROM report_batches WHERE id = ?').get(id);
  if (!rec) return res.status(404).json({ error: 'Batch not found' });
  const columns = JSON.parse(rec.columns_json);
  const allRows = deserializeRows(rec);
  const [rows, filterSummary] = applyFiltersAndSort(columns, allRows, req.query);
  const exportCols = resolveExportColumns(columns, req.query);
  const keys = resolveKeys(columns);
  const analytics = computeAnalytics(columns, rows, 'ALL', allRows.length, allRows);

  const wb = XLSX.utils.book_new();
  const dataRows = [exportCols.map((c) => c.label), ...rows.map((r) => exportCols.map((c) => r.cells[c.key] ?? ''))];
  const wsGrid = XLSX.utils.aoa_to_sheet(dataRows);
  XLSX.utils.book_append_sheet(wb, wsGrid, 'Grid View');

  // Sheet 2: Filtered Stat Cards (Location, Area, Status, Main Work Center) + Chart Data Tables
  const hs = analytics.headerStats || {};
  const summaryAoa = [
    ['LedgerGrid Operations — Filtered Report Summary'],
    ['Workbook', rec.file_name, 'Sheet', rec.sheet_name],
    ['Filter Scope', filterSummary || 'All Records (No Active Filter)', 'Matching Rows', rows.length, 'Total Workbook Rows', allRows.length],
    [],
    ['4 HEADER STAT CARDS (FILTERED DATA ONLY)'],
    ['Card', 'Matched Rows', 'Populated', 'Distinct Values', 'Top Breakdown (Filtered Count & Share)'],
    ...[
      ['Location', hs.location],
      ['Area', hs.area],
      ['Status', hs.status],
      ['Main Work Center', hs.mainWorkCenter],
    ].map(([title, st]) => {
      const bStr = st?.found
        ? st.breakdown.map((b) => `${b.name}: ${b.count} (${b.pct}%)`).join(' | ') || 'No populated values'
        : 'Column not found in workbook';
      return [title, st?.totalRows ?? rows.length, st?.populatedCount ?? 0, st?.distinctCount ?? 0, bStr];
    }),
    [],
    ['CHART 1 & 4 — PERIOD TREND (MONTHLY / DAILY)'],
    ['Period', 'Intake', 'Closed', 'On Time', 'Overdue', 'SLA %'],
    ...((analytics.monthlySeries.length <= 1 && analytics.dailySeries.length ? analytics.dailySeries : analytics.monthlySeries).map((s) => [
      s.label, s.total, s.closed, s.onTime, s.overdue, `${s.slaCompliancePct}%`,
    ])),
    [],
    ['CHART 2 — WORK CENTER SLA SPLIT'],
    ['Main Work Center', 'Total', 'On Time', 'Overdue', 'Open / Other', 'SLA %'],
    ...analytics.workCenterBars.map((w) => [w.name, w.total, w.onTime, w.overdue, w.other, `${w.compliancePct}%`]),
    [],
    ['CHART 3 — WEEKLY / DAILY OPERATIONS VOLUME'],
    ['Period', 'Total Intake', 'Closed', 'Overdue'],
    ...((analytics.monthlySeries.length <= 1 && analytics.dailySeries.length ? analytics.dailySeries : analytics.weeklySeries).map((w) => [
      w.label, w.total, w.closed, w.overdue,
    ])),
    [],
    ['CHART 5 — COMPANY / BREAKDOWN'],
    [analytics.companyColumnLabel || 'Breakdown', 'Total', 'On Time', 'Overdue', 'Open / Other', 'SLA %'],
    ...analytics.companyBreakdown.map((c) => [c.name, c.total, c.onTime, c.overdue, c.other, `${c.compliancePct}%`]),
  ];
  const wsSummary = XLSX.utils.aoa_to_sheet(summaryAoa);
  XLSX.utils.book_append_sheet(wb, wsSummary, 'Cards & Charts Summary');

  const out = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true });
  const base = path.parse(rec.file_name).name.replace(/[^\w.-]+/g, '_');
  const isSubset = Boolean(filterSummary) || exportCols.length < columns.length;
  const suffix = isSubset ? 'Filtered_Report' : 'Full_Report';
  res.setHeader('Content-Disposition', `attachment; filename="${base}_${suffix}.xlsx"`);
  res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(out);
});

// ---- Pure-Node Complete Landscape A4 PDF 1.4 Builder (Cards, Charts JPEG/Vector, All Columns & Rows) ----
function pdfSafeText(val) {
  return String(val ?? '')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7E]/g, ' ')
    .trim();
}

function pdfEsc(s) {
  return pdfSafeText(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function wrapCellLines(val, maxChars) {
  const clean = pdfSafeText(val);
  if (!clean) return ['-'];
  const cap = Math.max(4, maxChars);
  const out = [];
  let remaining = clean;
  while (remaining.length > cap) {
    let splitAt = remaining.lastIndexOf(' ', cap);
    if (splitAt < Math.floor(cap * 0.45)) splitAt = cap;
    out.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining) out.push(remaining);
  return out.length ? out : ['-'];
}

function parseJpegInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let off = 2;
  while (off + 8 < buf.length) {
    if (buf[off] !== 0xff) {
      off += 1;
      continue;
    }
    const marker = buf[off + 1];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      off += 2;
      continue;
    }
    const segLen = buf.readUInt16BE(off + 2);
    if ((marker === 0xc0 || marker === 0xc2) && off + 9 < buf.length) {
      const height = buf.readUInt16BE(off + 5);
      const width = buf.readUInt16BE(off + 7);
      const comps = buf[off + 9];
      if (width > 0 && height > 0) {
        return { width, height, colorSpace: comps === 1 ? '/DeviceGray' : '/DeviceRGB' };
      }
    }
    if (segLen < 2) break;
    off += 2 + segLen;
  }
  return null;
}

function createLandscapePdfDoc() {
  const pageW = 841.89;
  const pageH = 595.28;
  const margin = 24;
  const bottomLimit = 28;
  const pages = []; // { ops: [], xobjs: Set<string> }
  const images = []; // { name, buf, width, height, colorSpace }
  let curPage = null;
  let y = pageH - margin;

  function ensurePage() {
    if (!pages.length || !curPage) {
      curPage = { ops: [], xobjs: new Set() };
      pages.push(curPage);
      y = pageH - margin;
    }
  }

  function newPage() {
    curPage = { ops: [], xobjs: new Set() };
    pages.push(curPage);
    y = pageH - margin;
  }

  function drawText(text, x, ty, font = 'F1', size = 8, rgb = [0.09, 0.09, 0.11]) {
    curPage.ops.push(`BT /${font} ${size} Tf ${rgb[0]} ${rgb[1]} ${rgb[2]} rg 1 0 0 1 ${x.toFixed(2)} ${ty.toFixed(2)} Tm (${pdfEsc(text)}) Tj ET`);
  }

  function fillRect(x, ry, w, h, rgb) {
    curPage.ops.push(`q ${rgb[0]} ${rgb[1]} ${rgb[2]} rg ${x.toFixed(2)} ${ry.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f Q`);
  }

  function strokeRect(x, ry, w, h, rgb = [0.84, 0.84, 0.87], lw = 0.4) {
    curPage.ops.push(`q ${lw} w ${rgb[0]} ${rgb[1]} ${rgb[2]} RG ${x.toFixed(2)} ${ry.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re S Q`);
  }

  function addHeading(text, size = 12, bold = true) {
    ensurePage();
    if (y - (size + 8) < bottomLimit) newPage();
    drawText(text, margin, y - size, bold ? 'F2' : 'F1', size, [0.04, 0.04, 0.05]);
    y -= size + 6;
  }

  function addSpacer(px = 8) {
    ensurePage();
    y -= px;
  }

  function addHeaderCards(cards) {
    ensurePage();
    const cw = pageW - margin * 2;
    const gap = 10;
    const cardW = (cw - gap * (cards.length - 1)) / cards.length;
    const cardH = 108;
    if (y - cardH < bottomLimit) newPage();
    const topY = y;
    const boxY = topY - cardH;
    cards.forEach((card, idx) => {
      const cx = margin + idx * (cardW + gap);
      fillRect(cx, boxY, cardW, cardH, [0.97, 0.97, 0.99]);
      strokeRect(cx, boxY, cardW, cardH, [0.82, 0.84, 0.88], 0.6);
      drawText(card.title.toUpperCase(), cx + 8, topY - 14, 'F2', 7.5, [0.35, 0.38, 0.45]);
      drawText(String(card.countText), cx + 8, topY - 30, 'F2', 14, [0.06, 0.07, 0.1]);
      drawText(String(card.metaText), cx + 8, topY - 42, 'F1', 7, [0.35, 0.38, 0.45]);
      (card.lines || []).slice(0, 4).forEach((ln, li) => {
        drawText(ln.slice(0, 34), cx + 8, topY - 56 - li * 11, 'F1', 7, [0.15, 0.17, 0.22]);
      });
    });
    y = boxY - 8;
  }

  function addChartGridJpegs(chartImgs) {
    if (!chartImgs.length) return;
    ensurePage();
    const cw = pageW - margin * 2;
    const gap = 12;
    const halfW = (cw - gap) / 2;
    for (let i = 0; i < chartImgs.length; i++) {
      const item = chartImgs[i];
      const buf = item.buf;
      const info = parseJpegInfo(buf);
      if (!info) continue;
      const isFull = Boolean(item.wide) || (i === chartImgs.length - 1 && i % 2 === 0);
      const slotW = isFull ? cw : halfW;
      const maxH = isFull ? 215 : 195;
      const aspect = info.height / info.width;
      const drawW = Math.min(slotW - 8, maxH / aspect);
      const drawH = drawW * aspect;
      const boxH = drawH + 22;

      const colSlot = isFull ? 0 : (i % 2);
      if (colSlot === 0 || isFull) {
        if (y - boxH < bottomLimit) newPage();
      }
      const x = margin + (isFull ? 0 : colSlot * (halfW + gap));
      const topY = y;
      const boxY = topY - boxH;
      strokeRect(x, boxY, slotW, boxH, [0.84, 0.85, 0.89], 0.5);
      drawText(item.title || 'Chart', x + 8, topY - 13, 'F2', 8, [0.09, 0.09, 0.11]);

      const imName = `Im${images.length + 1}`;
      images.push({ name: imName, buf, width: info.width, height: info.height, colorSpace: info.colorSpace });
      curPage.xobjs.add(imName);
      const imgX = x + (slotW - drawW) / 2;
      const imgY = boxY + 4;
      curPage.ops.push(`q ${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${imgX.toFixed(2)} ${imgY.toFixed(2)} cm /${imName} Do Q`);

      if (isFull || colSlot === 1 || i === chartImgs.length - 1) {
        y = boxY - 10;
      }
    }
  }

  function addVectorBarPanel(title, items) {
    ensurePage();
    const bars = items.slice(0, 8);
    const panelH = 26 + Math.max(1, bars.length) * 14 + 8;
    if (y - panelH < bottomLimit) newPage();
    const cw = pageW - margin * 2;
    const topY = y;
    const boxY = topY - panelH;
    strokeRect(margin, boxY, cw, panelH, [0.84, 0.85, 0.89], 0.5);
    drawText(title, margin + 8, topY - 14, 'F2', 8.5, [0.06, 0.07, 0.1]);
    if (!bars.length) {
      drawText('No chart rows in active filter scope.', margin + 8, topY - 30, 'F1', 7.5, [0.4, 0.4, 0.45]);
    } else {
      const maxVal = Math.max(1, ...bars.map((b) => Number(b.total || 0)));
      const labelW = 140;
      const barMaxW = cw - labelW - 110;
      bars.forEach((b, idx) => {
        const ry = topY - 28 - idx * 14;
        drawText(String(b.label || b.name || '').slice(0, 26), margin + 8, ry + 2, 'F1', 7, [0.12, 0.13, 0.16]);
        const bw = (Number(b.total || 0) / maxVal) * barMaxW;
        fillRect(margin + labelW, ry + 1, Math.max(2, bw), 8, [0.14, 0.39, 0.92]);
        drawText(`${b.total} rows (Closed/OnTime: ${b.onTime ?? b.closed ?? 0}, Overdue: ${b.overdue ?? 0})`, margin + labelW + bw + 6, ry + 2, 'F1', 6.8, [0.3, 0.32, 0.38]);
      });
    }
    y = boxY - 8;
  }

  function addTable({ headers, rows, colWidths, fontSize = 6.8, lineHeight = 8.4 }) {
    ensurePage();
    const totalW = colWidths.reduce((a, b) => a + b, 0);
    const maxCharsArr = colWidths.map((w) => Math.max(4, Math.floor((w - 6) / (fontSize * 0.54))));
    const headerWrapped = headers.map((h, i) => wrapCellLines(h, maxCharsArr[i]));
    const headerH = Math.max(1, ...headerWrapped.map((lines) => lines.length)) * lineHeight + 7;

    function drawTableHeader() {
      if (y - headerH < bottomLimit) newPage();
      const topY = y;
      const boxY = topY - headerH;
      fillRect(margin, boxY, totalW, headerH, [0.07, 0.07, 0.09]);
      let cx = margin;
      for (let i = 0; i < headers.length; i++) {
        strokeRect(cx, boxY, colWidths[i], headerH, [0.22, 0.22, 0.26], 0.35);
        headerWrapped[i].forEach((ln, li) => {
          drawText(ln, cx + 3, topY - 4 - (li + 0.82) * lineHeight, 'F2', fontSize, [1, 1, 1]);
        });
        cx += colWidths[i];
      }
      curPage.ops.push('0.35 w 0.85 0.85 0.88 RG');
      y = boxY;
    }

    drawTableHeader();
    rows.forEach((row, rIdx) => {
      const wrappedCols = colWidths.map((_, i) => wrapCellLines(row[i] ?? '-', maxCharsArr[i]));
      const rowH = Math.max(1, ...wrappedCols.map((lines) => lines.length)) * lineHeight + 3.6;
      if (y - rowH < bottomLimit) {
        newPage();
        drawTableHeader();
      }
      const topY = y;
      const boxY = topY - rowH;
      if (rIdx % 2 === 1) {
        curPage.ops.push(`0.97 0.97 0.98 rg ${margin.toFixed(1)} ${boxY.toFixed(1)} ${totalW.toFixed(1)} ${rowH.toFixed(1)} re f`);
      }
      const borderLines = [`${margin.toFixed(1)} ${boxY.toFixed(1)} ${totalW.toFixed(1)} ${rowH.toFixed(1)} re`];
      let cx = margin;
      for (let i = 0; i < colWidths.length - 1; i++) {
        cx += colWidths[i];
        borderLines.push(`${cx.toFixed(1)} ${boxY.toFixed(1)} m ${cx.toFixed(1)} ${topY.toFixed(1)} l`);
      }
      borderLines.push('S');
      curPage.ops.push(borderLines.join(' '));
      cx = margin;
      const textOps = [`BT /F1 ${fontSize} Tf 0.09 0.09 0.11 rg`];
      for (let i = 0; i < colWidths.length; i++) {
        const lines = wrappedCols[i];
        for (let li = 0; li < lines.length; li++) {
          const ty = topY - 2.4 - (li + 0.82) * lineHeight;
          textOps.push(`1 0 0 1 ${(cx + 3).toFixed(1)} ${ty.toFixed(1)} Tm (${pdfEsc(lines[li])}) Tj`);
        }
        cx += colWidths[i];
      }
      textOps.push('ET');
      curPage.ops.push(textOps.join(' '));
      y = boxY;
    });
  }

  function toBuffer() {
    ensurePage();
    const totalPages = pages.length;
    const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
    const offsets = [0];
    let bytePos = chunks[0].length;

    function pushObjBuffer(buf) {
      offsets.push(bytePos);
      chunks.push(buf);
      bytePos += buf.length;
    }

    const pageObjNums = [];
    for (let p = 0; p < totalPages; p++) {
      pageObjNums.push(5 + p * 2);
    }
    const imgStartNum = 5 + totalPages * 2;
    const imgObjNumMap = new Map();
    images.forEach((img, idx) => imgObjNumMap.set(img.name, imgStartNum + idx));

    pushObjBuffer(Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'));
    pushObjBuffer(Buffer.from(`2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${totalPages} >>\nendobj\n`, 'latin1'));
    pushObjBuffer(Buffer.from('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'));
    pushObjBuffer(Buffer.from('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n', 'latin1'));

    for (let p = 0; p < totalPages; p++) {
      const pageNum = 5 + p * 2;
      const contentNum = pageNum + 1;
      const pageOps = [...pages[p].ops];
      pageOps.push(
        `BT /F1 7 Tf 0.45 0.45 0.50 rg 1 0 0 1 ${(pageW - 95).toFixed(2)} 12.00 Tm (Page ${p + 1} of ${totalPages}) Tj ET`
      );
      const compressed = zlib.deflateSync(Buffer.from(pageOps.join('\n'), 'latin1'), { level: 9 });
      const xobjRefs = [...pages[p].xobjs].map((n) => `/${n} ${imgObjNumMap.get(n)} 0 R`).join(' ');
      const xobjDict = xobjRefs ? ` /XObject << ${xobjRefs} >>` : '';
      const pageObj = `${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >>${xobjDict} >> /Contents ${contentNum} 0 R >>\nendobj\n`;
      pushObjBuffer(Buffer.from(pageObj, 'latin1'));
      const streamHead = Buffer.from(`${contentNum} 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'latin1');
      const streamFoot = Buffer.from('\nendstream\nendobj\n', 'latin1');
      pushObjBuffer(Buffer.concat([streamHead, compressed, streamFoot]));
    }

    for (let i = 0; i < images.length; i++) {
      const img = images[i];
      const objNum = imgStartNum + i;
      const head = Buffer.from(
        `${objNum} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace ${img.colorSpace} /BitsPerComponent 8 /Filter /DCTDecode /Length ${img.buf.length} >>\nstream\n`,
        'latin1'
      );
      const foot = Buffer.from('\nendstream\nendobj\n', 'latin1');
      pushObjBuffer(Buffer.concat([head, img.buf, foot]));
    }

    const xrefStart = bytePos;
    const xrefLines = [`xref\n0 ${offsets.length}\n0000000000 65535 f \n`];
    for (let i = 1; i < offsets.length; i++) {
      xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
    }
    xrefLines.push(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);
    chunks.push(Buffer.from(xrefLines.join(''), 'latin1'));
    return Buffer.concat(chunks);
  }

  return { addHeading, addSpacer, addHeaderCards, addChartGridJpegs, addVectorBarPanel, addTable, newPage, toBuffer, contentWidth: pageW - margin * 2 };
}

function handleBatchPdfExport(req, res) {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid batch ID' });
  const rec = getDb().prepare('SELECT * FROM report_batches WHERE id = ?').get(id);
  if (!rec) return res.status(404).json({ error: 'Batch not found' });

  const columns = JSON.parse(rec.columns_json);
  const allRows = deserializeRows(rec);
  const [rows, filterSummary] = applyFiltersAndSort(columns, allRows, req.query);
  const exportCols = resolveExportColumns(columns, req.query);
  const analytics = computeAnalytics(columns, rows, 'ALL', allRows.length, allRows);
  const hs = analytics.headerStats || {};

  const rawChartImages = Array.isArray(req.body?.chartImages) ? req.body.chartImages : [];
  const chartImgs = [];
  for (const item of rawChartImages.slice(0, 6)) {
    const dataUrl = String(item?.dataUrl || '');
    const m = /^data:image\/jpe?g;base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl);
    if (m) {
      chartImgs.push({ title: String(item.title || 'Chart'), wide: Boolean(item.wide), buf: Buffer.from(m[1], 'base64') });
    }
  }

  const pdf = createLandscapePdfDoc();
  const cw = pdf.contentWidth;
  pdf.addHeading(`LedgerGrid Operations Report - ${rec.file_name}`, 14, true);
  pdf.addHeading(
    `Sheet: ${rec.sheet_name} | ${filterSummary ? `Scope: ${filterSummary}` : `Total Items: ${rec.row_count}`} | Filtered Rows: ${rows.length} | Visible Columns: ${exportCols.length} of ${columns.length} | Generated: ${new Date().toISOString()}`,
    8.5,
    false
  );
  pdf.addSpacer(6);

  const buildCardPayload = (title, st) => ({
    title,
    countText: `${rows.length} rows`,
    metaText: st?.found ? `${st.populatedCount} populated · ${st.distinctCount} distinct` : 'Column not in workbook',
    lines: st?.found
      ? (st.breakdown.length ? st.breakdown.slice(0, 4).map((b) => `${b.name}: ${b.count} (${b.pct}%)`) : ['No values in filtered scope'])
      : [`Column ${title} not detected`],
  });

  pdf.addHeaderCards([
    buildCardPayload('Location', hs.location),
    buildCardPayload('Area', hs.area),
    buildCardPayload('Status', hs.status),
    buildCardPayload('Main Work Center', hs.mainWorkCenter),
  ]);

  if (chartImgs.length) {
    pdf.addHeading(`Filtered Charts (${rows.length} Matching Rows)`, 10.5, true);
    pdf.addChartGridJpegs(chartImgs);
  } else {
    const trendData = analytics.monthlySeries.length <= 1 && analytics.dailySeries.length ? analytics.dailySeries : analytics.monthlySeries;
    pdf.addVectorBarPanel(`Period Intake & Closure Trend (${rows.length} Filtered Rows)`, trendData);
    pdf.addVectorBarPanel(`Main Work Center Breakdown (${rows.length} Filtered Rows)`, analytics.workCenterBars);
  }

  pdf.newPage();

  // Export exact visible grid columns & filtered/sorted rows (in up to 10-column bands)
  const bandSize = exportCols.length > 8 ? 10 : Math.max(1, exportCols.length);
  for (let bandIdx = 0; bandIdx < Math.max(1, exportCols.length); bandIdx += bandSize) {
    const bandCols = exportCols.slice(bandIdx, bandIdx + bandSize);
    if (bandIdx > 0) pdf.newPage();
    pdf.addHeading(
      `Grid Records - Columns ${bandIdx + 1}-${Math.min(exportCols.length, bandIdx + bandCols.length)} of ${exportCols.length} (${rows.length} Rows)`,
      10,
      true
    );
    if (!rows.length) {
      pdf.addHeading('No records match the current filter criteria.', 8.5, false);
      continue;
    }
    const rowNumW = 32;
    const dataColW = (cw - rowNumW) / Math.max(1, bandCols.length);
    const colWidths = [rowNumW, ...bandCols.map(() => dataColW)];
    const headers = ['Row #', ...bandCols.map((c) => c.label)];
    const tableRows = rows.map((r, idx) => [
      String(r.rowIndex ?? r.rowNumber ?? idx + 1),
      ...bandCols.map((c) => {
        const v = r.cells?.[c.key];
        return v === undefined || v === null || String(v).trim() === '' ? '-' : String(v);
      }),
    ]);
    const useDense = bandCols.length > 8;
    pdf.addTable({ headers, rows: tableRows, colWidths, fontSize: useDense ? 5.6 : 6.4, lineHeight: useDense ? 6.8 : 7.8 });
  }

  const outBuf = pdf.toBuffer();
  const base = path.parse(rec.file_name).name.replace(/[^\w.-]+/g, '_');
  const isSubset = Boolean(filterSummary) || exportCols.length < columns.length;
  const suffix = isSubset ? 'Filtered_Report' : 'Full_Report';
  res.setHeader('Content-Disposition', `attachment; filename="${base}_${suffix}.pdf"`);
  res.type('application/pdf').send(outBuf);
}

app.get('/api/batches/:id/export/pdf', handleBatchPdfExport);
app.post('/api/batches/:id/export/pdf', handleBatchPdfExport);

const UPLOAD_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const UPLOAD_TMP_ROOT = path.join(os.tmpdir(), 'lg_uploads');
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_CHUNKS = 200;

function resolveUploadDir(uploadId) {
  if (typeof uploadId !== 'string' || !UPLOAD_ID_RE.test(uploadId)) {
    throw new Error('Invalid upload session identifier.');
  }
  fs.mkdirSync(UPLOAD_TMP_ROOT, { recursive: true });
  const realRoot = fs.realpathSync(UPLOAD_TMP_ROOT);
  const target = path.resolve(realRoot, uploadId);
  if (!target.startsWith(realRoot + path.sep)) {
    throw new Error('Invalid upload directory path.');
  }
  return target;
}

function validateUploadExt(filename) {
  const safeName = path.basename(String(filename || '').trim());
  const lower = safeName.toLowerCase();
  if (lower.endsWith('.xls')) {
    throw new Error('Legacy .xls binary format is not supported directly. Please save the workbook as .xlsx or .csv and upload again.');
  }
  if (!lower.endsWith('.xlsx') && !lower.endsWith('.xlsm') && !lower.endsWith('.csv')) {
    throw new Error('Unsupported format. Please upload .xlsx, .xlsm, or .csv.');
  }
  return safeName;
}

function cleanupStaleUploadDirs() {
  try {
    if (!fs.existsSync(UPLOAD_TMP_ROOT)) return;
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const entry of fs.readdirSync(UPLOAD_TMP_ROOT)) {
      const p = path.join(UPLOAD_TMP_ROOT, entry);
      try {
        const st = fs.statSync(p);
        if (st.isDirectory() && st.mtimeMs < cutoff) {
          fs.rmSync(p, { recursive: true, force: true });
        }
      } catch {
        // ignore cleanup race
      }
    }
  } catch {
    // ignore cleanup failure
  }
}

function parseRestoreMeta(rawId, rawConfirmed) {
  const cand = Number.parseInt(String(rawId ?? '').trim(), 10);
  const restoreBatchId = Number.isInteger(cand) && cand >= 1 && cand <= 1_000_000_000 ? cand : null;
  const restoreConfirmed = ['1', 'true', 'yes'].includes(String(rawConfirmed ?? '').trim().toLowerCase());
  return { restoreBatchId, restoreConfirmed };
}

function savePendingBatch(parsed, restoreBatchId = null, restoreConfirmed = false) {
  const uploadedAt = new Date().toISOString();
  const blob = serializeRows(parsed.rows);
  const d = getDb();
  const isConfInt = restoreConfirmed ? 1 : 0;
  if (restoreBatchId !== null) {
    const existing = d.prepare('SELECT id, file_name, sheet_name, row_count, is_confirmed, uploaded_at FROM report_batches WHERE id = ?').get(restoreBatchId);
    if (existing) {
      const sameSig =
        existing.file_name.trim().toLowerCase() === parsed.fileName.trim().toLowerCase() &&
        existing.sheet_name.trim().toLowerCase() === parsed.sheetName.trim().toLowerCase() &&
        Number(existing.row_count) === Number(parsed.rowCount);
      if (sameSig) {
        if (restoreConfirmed && !existing.is_confirmed) {
          d.prepare('UPDATE report_batches SET is_confirmed = 1 WHERE id = ?').run(restoreBatchId);
        }
        return {
          id: restoreBatchId,
          uploadedAt: existing.uploaded_at,
          fileName: parsed.fileName,
          sheetName: parsed.sheetName,
          rowCount: parsed.rowCount,
          columnCount: parsed.columnCount,
          isConfirmed: Boolean(existing.is_confirmed || restoreConfirmed),
          columns: parsed.columns,
        };
      }
    } else {
      d.prepare('DELETE FROM report_batches WHERE is_confirmed = 0 AND id != ?').run(restoreBatchId);
      d.prepare(
        'INSERT INTO report_batches (id, file_name, sheet_name, uploaded_at, row_count, column_count, columns_json, rows_json, rows_blob, is_confirmed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(restoreBatchId, parsed.fileName, parsed.sheetName, uploadedAt, parsed.rowCount, parsed.columnCount, JSON.stringify(parsed.columns), '[]', blob, isConfInt);
      return {
        id: restoreBatchId,
        uploadedAt,
        fileName: parsed.fileName,
        sheetName: parsed.sheetName,
        rowCount: parsed.rowCount,
        columnCount: parsed.columnCount,
        isConfirmed: Boolean(isConfInt),
        columns: parsed.columns,
      };
    }
  }
  d.prepare('DELETE FROM report_batches WHERE is_confirmed = 0').run();
  const info = d
    .prepare('INSERT INTO report_batches (file_name, sheet_name, uploaded_at, row_count, column_count, columns_json, rows_json, rows_blob, is_confirmed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(parsed.fileName, parsed.sheetName, uploadedAt, parsed.rowCount, parsed.columnCount, JSON.stringify(parsed.columns), '[]', blob, isConfInt);
  return {
    id: Number(info.lastInsertRowid),
    uploadedAt,
    fileName: parsed.fileName,
    sheetName: parsed.sheetName,
    rowCount: parsed.rowCount,
    columnCount: parsed.columnCount,
    isConfirmed: Boolean(isConfInt),
    columns: parsed.columns,
  };
}

app.post('/api/upload', async (req, res) => {
  try {
    const files = await parseMultipart(req);
    const f = files[0];
    if (!f || !f.filename) return res.status(400).json({ error: 'No file part provided' });
    let buf = f.buffer;
    if (String(req.headers['x-compressed'] || '').trim().toLowerCase() === 'gzip') {
      buf = zlib.gunzipSync(buf, { maxOutputLength: MAX_UPLOAD_BYTES });
    }
    const { restoreBatchId, restoreConfirmed } = parseRestoreMeta(
      req.headers['x-restore-batch-id'],
      req.headers['x-restore-confirmed']
    );
    const parsed = parseWorkbookBuffer(buf, f.filename);
    res.status(201).json(savePendingBatch(parsed, restoreBatchId, restoreConfirmed));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/upload/chunk', express.raw({ type: 'application/octet-stream', limit: '4mb' }), (req, res) => {
  cleanupStaleUploadDirs();
  const uploadId = String(req.headers['x-upload-id'] || '').trim();
  const rawName = decodeURIComponent(String(req.headers['x-file-name'] || '').trim());
  const chunkIndex = Number.parseInt(String(req.headers['x-chunk-index'] || '-1'), 10);
  const totalChunks = Number.parseInt(String(req.headers['x-total-chunks'] || '0'), 10);

  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_TOTAL_CHUNKS || !Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
    return res.status(400).json({ error: 'Chunk index out of allowed range.' });
  }

  let uploadDir;
  try {
    validateUploadExt(rawName);
    uploadDir = resolveUploadDir(uploadId);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const chunkBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!chunkBuf.length || chunkBuf.length > MAX_CHUNK_BYTES) {
    return res.status(400).json({ error: 'Chunk payload is empty or exceeds per-chunk limit.' });
  }

  fs.mkdirSync(uploadDir, { recursive: true });
  const partName = `part_${String(chunkIndex).padStart(5, '0')}`;
  fs.writeFileSync(path.join(uploadDir, partName), chunkBuf);

  let totalSize = 0;
  for (const fn of fs.readdirSync(uploadDir)) {
    if (fn.startsWith('part_')) {
      try {
        totalSize += fs.statSync(path.join(uploadDir, fn)).size;
      } catch {
        // ignore stat race
      }
    }
  }
  if (totalSize > MAX_UPLOAD_BYTES) {
    fs.rmSync(uploadDir, { recursive: true, force: true });
    return res.status(413).json({ error: 'Combined upload exceeds 100 MB limit.' });
  }

  res.json({ ok: true, chunkIndex, receivedBytes: chunkBuf.length });
});

app.post('/api/upload/complete', (req, res) => {
  const body = req.body || {};
  const uploadId = String(body.uploadId || '').trim();
  const rawName = String(body.fileName || '').trim();
  const totalChunks = Number.parseInt(String(body.totalChunks ?? 0), 10);

  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_TOTAL_CHUNKS) {
    return res.status(400).json({ error: 'Invalid totalChunks range.' });
  }

  let safeName;
  let uploadDir;
  try {
    safeName = validateUploadExt(rawName);
    uploadDir = resolveUploadDir(uploadId);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const missingChunks = [];
  for (let i = 0; i < totalChunks; i += 1) {
    const partPath = path.join(uploadDir, `part_${String(i).padStart(5, '0')}`);
    if (!fs.existsSync(partPath)) missingChunks.push(i);
  }
  if (missingChunks.length) {
    return res.status(409).json({
      error: 'Upload chunk missing on worker; retrying missing chunks.',
      missingChunks,
    });
  }

  try {
    const parts = [];
    let totalSize = 0;
    for (let i = 0; i < totalChunks; i += 1) {
      const partPath = path.join(uploadDir, `part_${String(i).padStart(5, '0')}`);
      const partBuf = fs.readFileSync(partPath);
      totalSize += partBuf.length;
      if (totalSize > MAX_UPLOAD_BYTES) {
        return res.status(413).json({ error: 'Combined upload exceeds 100 MB limit.' });
      }
      parts.push(partBuf);
    }
    const parsed = parseWorkbookBuffer(Buffer.concat(parts), safeName);
    const { restoreBatchId, restoreConfirmed } = parseRestoreMeta(
      body.restoreBatchId ?? req.headers['x-restore-batch-id'],
      body.restoreConfirmed ?? req.headers['x-restore-confirmed']
    );
    return res.status(201).json(savePendingBatch(parsed, restoreBatchId, restoreConfirmed));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  } finally {
    fs.rmSync(uploadDir, { recursive: true, force: true });
  }
});

const AI_NAMED_COLORS = {
  red: '#dc2626', crimson: '#e11d48', blue: '#2563eb', sky: '#0284c7',
  green: '#16a34a', emerald: '#059669', amber: '#d97706', orange: '#ea580c',
  yellow: '#ca8a04', purple: '#9333ea', violet: '#7c3aed', indigo: '#4f46e5',
  pink: '#db2777', rose: '#e11d48', teal: '#0d9488', black: '#09090b', slate: '#334155',
};

function dispatchAiReadyEvent(promptId, currentCfg) {
  const d = getDb();
  const batches = d
    .prepare('SELECT id, file_name, sheet_name, row_count, column_count, uploaded_at, columns_json, rows_json, rows_blob FROM report_batches WHERE is_confirmed = 1 ORDER BY id DESC')
    .all();
  const customCnt = d.prepare('SELECT COUNT(*) AS cnt FROM custom_charts').get().cnt;
  const grCnt = d.prepare('SELECT COUNT(*) AS cnt FROM saved_graph_reports').get().cnt;
  const pid = String(promptId || '').trim().toLowerCase();

  if (pid === 'live_summary') {
    if (!batches.length) {
      return {
        reply: `No confirmed workbooks saved yet (${customCnt} custom chart(s), ${grCnt} saved graph report(s)). Upload a CSV or Excel workbook in Workspace & Pivots to compute live SLA metrics and pivots.`,
        actionsExecuted: ['Inspected live database'],
        graphConfig: currentCfg,
        suggestedActions: [
          { label: 'Open Workspace', type: 'navigate', href: '/reports' },
          { label: 'Open Custom Charts', type: 'navigate', href: '/custom-charts' },
        ],
        source: 'event_handler',
      };
    }
    const latest = batches[0];
    const cols = JSON.parse(latest.columns_json);
    const rows = deserializeRows(latest);
    const an = computeAnalytics(cols, rows, 'ALL');
    const totalAllRows = batches.reduce((acc, b) => acc + Number(b.row_count || 0), 0);
    return {
      reply:
        `Workspace Summary (${batches.length} confirmed batch(es), ${totalAllRows.toLocaleString()} combined rows):\n` +
        `• Latest: ${latest.file_name} (${latest.sheet_name}) — ${an.totalRows.toLocaleString()} rows × ${cols.length} columns\n` +
        `• Closed: ${an.closedCount.toLocaleString()} · Open Backlog: ${an.openCount.toLocaleString()}\n` +
        `• SLA Compliance: ${an.slaCompliancePct}% (On Time: ${an.onTimeCount.toLocaleString()} · Overdue: ${an.overdueCount.toLocaleString()})\n` +
        `• Saved Studio Assets: ${customCnt} Custom Chart(s), ${grCnt} Graph Report(s)`,
      actionsExecuted: ['Computed live SLA summary from database'],
      graphConfig: currentCfg,
      suggestedActions: [
        { label: 'Print History PDF', type: 'print_history_pdf' },
        { label: 'Open Workspace', type: 'navigate', href: '/reports' },
      ],
      source: 'event_handler',
    };
  }

  if (pid === 'brand_rules_list') {
    const rules = currentCfg.companyColors || [];
    if (!rules.length) {
      return {
        reply: 'No company brand rules are saved yet. Save one in Custom Charts (or run the Company ABC prompt) and it will apply automatically whenever that company is used.',
        actionsExecuted: ['Checked Saved Brand Rules (0 found)'],
        graphConfig: currentCfg,
        suggestedActions: [
          { label: 'Save Company ABC (red + gear)', type: 'run_prompt', promptId: 'auto_brand_abc' },
          { label: 'Open Custom Charts', type: 'navigate', href: '/custom-charts' },
        ],
        source: 'event_handler',
      };
    }
    const lines = rules.map((r) => `• ${r.company}: ${r.color} · icon '${r.icon || 'building'}'${r.iconDataUrl ? ' · PNG logo' : ''}`);
    return {
      reply: `Saved Company Brand Rules (${rules.length}):\n${lines.join('\n')}`,
      actionsExecuted: [`Loaded ${rules.length} saved company rule(s)`],
      graphConfig: currentCfg,
      suggestedActions: [{ label: 'Open Custom Charts', type: 'navigate', href: '/custom-charts' }],
      source: 'event_handler',
    };
  }

  if (pid === 'auto_brand_abc') {
    const updatedCfg = upsertCompanyColorRules([
      { company: 'Company ABC', color: '#dc2626', icon: 'settings', note: 'Saved via AI Ready Prompt' },
    ]);
    return {
      reply:
        "Saved brand rule: Company ABC → Red (#dc2626) + Settings Gear icon.\n" +
        "Any chart using 'Company ABC' in Custom Charts or Workspace will now apply this color and icon automatically.",
      actionsExecuted: ['Saved Company ABC (#dc2626, settings icon)'],
      graphConfig: updatedCfg,
      suggestedActions: [
        { label: 'Open Custom Charts', type: 'navigate', href: '/custom-charts' },
        { label: 'Show Saved Rules', type: 'run_prompt', promptId: 'brand_rules_list' },
      ],
      source: 'event_handler',
    };
  }

  const guides = {
    custom_charts_guide: {
      reply:
        'Saved Company Icons & Colors:\n' +
        '1. Open Custom Charts and save a rule under Saved Company Brand Rules (pick color, icon like Settings Gear, or upload a PNG logo).\n' +
        '2. Typing a matching company name in Step 3 auto-fills its color and icon, and keeping Auto-Save checked remembers new ones.\n' +
        "3. Click '+ Use' on any saved company rule to insert it into your active chart immediately.",
      suggestedActions: [{ label: 'Open Custom Charts', type: 'navigate', href: '/custom-charts' }],
    },
    pdf_export_guide: {
      reply:
        'Complete Zero-Truncation PDF Printing:\n' +
        "• History & Exports -> 'Print Report to PDF' exports summary KPIs, all confirmed batches, Batch Diff, charts, all 4 operational pivots, and every row across every column.\n" +
        "• Each batch row's 'Print PDF' button and Workspace 'Export PDF' export all columns (in 8-column bands) and all rows with repeating headers.",
      suggestedActions: [
        { label: 'Print History PDF', type: 'print_history_pdf' },
        { label: 'Open History & Exports', type: 'navigate', href: '/' },
      ],
    },
    batch_diff_guide: {
      reply:
        'Batch-to-Batch Diff Comparison:\n' +
        '1. Open History & Exports and select Baseline vs Target batches under Batch-to-Batch Diff.\n' +
        '2. Inspect added, removed, newly closed, and newly overdue notification counts plus Work Center deltas.\n' +
        "3. Click 'Print Diff PDF' to download the comparison report.",
      suggestedActions: [{ label: 'Open History & Diff', type: 'navigate', href: '/' }],
    },
    upload_guide: {
      reply:
        'Upload & Confirmation Workflow:\n' +
        '1. Go to Workspace & Pivots and upload an .xlsx or .csv workbook (handles 13k–126k+ rows).\n' +
        '2. Review the grid, filters, and pivots while the Conversion Review Lock protects History.\n' +
        "3. Click 'Confirm & Save to History' to commit the batch permanently.",
      suggestedActions: [{ label: 'Open Workspace', type: 'navigate', href: '/reports' }],
    },
    pivots_guide: {
      reply:
        '5 Reconciled Operational Pivot Tables:\n' +
        '• Main WorkCtr × SLA Status\n• Priority × SLA Status\n• Priority × Ageing\n• Planner Group × Coding\n• Custom Pivot (any row/col/metric)\n' +
        'Every Row Total, Column Total, and Grand Total reconciles 100% with the active filter scope.',
      suggestedActions: [{ label: 'Open Workspace', type: 'navigate', href: '/reports' }],
    },
  };
  if (guides[pid]) {
    return {
      reply: guides[pid].reply,
      actionsExecuted: [`Executed prompt handler: ${pid}`],
      graphConfig: currentCfg,
      suggestedActions: guides[pid].suggestedActions,
      source: 'event_handler',
    };
  }
  return null;
}

app.post('/api/ai-helper', async (req, res) => {
  const message = String(req.body?.message || '').trim();
  const promptId = String(req.body?.promptId || '').trim();
  if (!message) return res.status(400).json({ error: 'Please type a message or click a ready prompt.' });

  let cfg = loadGraphConfig();
  if (promptId) {
    const evRes = dispatchAiReadyEvent(promptId, cfg);
    if (evRes) return res.json(evRes);
  }

  const low = message.toLowerCase();
  const colorMatches = [...message.matchAll(/([A-Za-z0-9 &_-]{2,30})\s+(?:is|=|:)\s+(#[0-9a-fA-F]{6}|red|crimson|blue|sky|green|emerald|amber|orange|yellow|purple|violet|indigo|pink|rose|teal|black|slate)/gi)];
  if (colorMatches.length) {
    const iconMatch = low.match(/\b(settings|gear|building|factory|wrench|shield|star|zap|truck|layers)\b/);
    const chosenIcon = iconMatch ? (iconMatch[1] === 'gear' ? 'settings' : iconMatch[1]) : 'building';
    const rules = colorMatches.map((m) => ({
      company: m[1].trim(),
      color: m[2].startsWith('#') ? m[2] : (AI_NAMED_COLORS[m[2].toLowerCase()] || '#0284c7'),
      icon: chosenIcon,
      note: 'Saved via AI Helper',
    }));
    cfg = upsertCompanyColorRules(rules);
    return res.json({
      reply: `Saved company brand rule(s): ${rules.map((r) => `${r.company} (${r.color}, ${r.icon})`).join(', ')}. Workspace and Custom Charts will apply them automatically.`,
      actionsExecuted: [`Saved ${rules.length} company brand rule(s).`],
      graphConfig: cfg,
      suggestedActions: [{ label: 'Open Custom Charts', type: 'navigate', href: '/custom-charts' }],
      source: 'system_guide',
    });
  }

  if (low.includes('summary') || low.includes('sla') || low.includes('status')) {
    return res.json(dispatchAiReadyEvent('live_summary', cfg));
  }
  if (low.includes('brand') || low.includes('color') || low.includes('icon')) {
    return res.json(dispatchAiReadyEvent('brand_rules_list', cfg));
  }
  if (low.includes('pdf') || low.includes('print') || low.includes('export')) {
    return res.json(dispatchAiReadyEvent('pdf_export_guide', cfg));
  }
  if (low.includes('diff') || low.includes('compare')) {
    return res.json(dispatchAiReadyEvent('batch_diff_guide', cfg));
  }
  if (low.includes('pivot')) {
    return res.json(dispatchAiReadyEvent('pivots_guide', cfg));
  }
  if (low.includes('upload') || low.includes('excel') || low.includes('csv')) {
    return res.json(dispatchAiReadyEvent('upload_guide', cfg));
  }

  return res.json(dispatchAiReadyEvent('live_summary', cfg));
});

app.listen(PORT, '0.0.0.0', () => {
  getDb();
  console.log(`LedgerGrid Ops listening on http://0.0.0.0:${PORT}`);
});
