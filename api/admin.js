'use strict';
// Daftar — control page API (the page itself is admin.html).
// No dependencies:
//   POST /api/admin?action=login         -> sets the admin cookie
//   GET  /api/admin?action=session       -> {authed, configured}
//   POST /api/admin?action=logout
//   GET  /api/admin?action=list          -> notes list
//   POST /api/admin?action=save          -> add or update a note {id?, title, text}
//   POST /api/admin?action=delete        -> {id}
//   POST /api/admin?action=ocr           -> {image: dataURL} -> {text}
//
// Storage: one JSON document in Vercel Blob (notes/daftar-notes.json).
// The chat endpoint reuses notesFor(question) from here, so the app answers
// from the uploaded notes as well as from general knowledge.

const crypto = require('crypto');

const GEMINI_API = 'https://generativelanguage.googleapis.com/v1beta';
const GEMINI_KEY = (process.env.GEMINI_API_KEY || '').trim();
const PASSWORD = (process.env.ADMIN_PASSWORD || '').trim();

const NOTES_PATH = 'notes/daftar-notes.json';
const COOKIE = 'daftar_admin';
const COOKIE_MAX_AGE = 60 * 60 * 24 * 30;
const MAX_NOTE_CHARS = 400000;
const MAX_TOTAL_CHARS = 2500000;
const MAX_BODY_CHARS = 3000000;
const MODELS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-flash-latest'];

const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
const USER_COOKIE = 'daftar_user';
const USERS_PATH = 'users/daftar-users.json';
const FEEDBACK_PATH = 'feedback/daftar-feedback.json';

// A student can send a handful of reports an hour, not a stream.
const fbHits = new Map();
function feedbackAllowed(sub) {
  const now = Date.now();
  const rec = fbHits.get(sub) || { n: 0, t: now };
  if (now - rec.t > 60 * 60 * 1000) { rec.n = 0; rec.t = now; }
  rec.n += 1;
  fbHits.set(sub, rec);
  return rec.n <= 8;
}
const JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

// ---------------------------------------------------------------- helpers

function json(res, code, obj) {
  res.statusCode = code;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(obj));
}

async function readBody(req) {
  const b = req.body;
  if (b && typeof b === 'object' && !Buffer.isBuffer(b)) return b;
  if (Buffer.isBuffer(b)) {
    try { return JSON.parse(b.toString('utf8') || '{}'); } catch { return null; }
  }
  if (typeof b === 'string' && b) {
    try { return JSON.parse(b); } catch { return null; }
  }
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > MAX_BODY_CHARS) return null;
  }
  try { return JSON.parse(raw || '{}'); } catch { return null; }
}

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i < 0) return;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  });
  return out;
}

function sessionToken() {
  return crypto.createHmac('sha256', 'daftar-admin-v1:' + PASSWORD).update('session').digest('hex');
}

function same(a, b) {
  const A = Buffer.from(String(a || ''));
  const B = Buffer.from(String(b || ''));
  if (A.length !== B.length || A.length === 0) return false;
  return crypto.timingSafeEqual(A, B);
}

function isAuthed(req) {
  if (!PASSWORD) return false;
  const c = parseCookies(req.headers && req.headers.cookie)[COOKIE];
  return Boolean(c) && same(c, sessionToken());
}

function clientIp(req) {
  const h = (req.headers && (req.headers['x-forwarded-for'] || req.headers['x-real-ip'])) || '';
  return String(h).split(',')[0].trim() || 'x';
}

const loginHits = new Map();
// Sign-ins are counted per account where we know it, and the network ceiling is
// wide enough for a whole class signing up in one lecture hall.
const LOGIN_PER_NET = 80;
const LOGIN_PER_ACCOUNT = 20;

function loginAllowed(ip) {
  const now = Date.now();
  const rec = loginHits.get(ip) || { n: 0, t: now };
  if (now - rec.t > 10 * 60 * 1000) { rec.n = 0; rec.t = now; }
  rec.n += 1;
  loginHits.set(ip, rec);
  return rec.n <= LOGIN_PER_NET;
}

const subHits = new Map();
function loginAllowedFor(sub) {
  const now = Date.now();
  const rec = subHits.get(sub) || { n: 0, t: now };
  if (now - rec.t > 10 * 60 * 1000) { rec.n = 0; rec.t = now; }
  rec.n += 1;
  subHits.set(sub, rec);
  return rec.n <= LOGIN_PER_ACCOUNT;
}

// ---------------------------------------------------------------- blob store
// Vercel Blob over plain fetch: no SDK, no package.json, no build step.

function cleanSecret(v) {
  return String(v || '').trim().replace(/^["']+|["']+$/g, '').trim();
}

// A token pasted on a phone often arrives with spaces, newlines, quotes or the
// whole `BLOB_READ_WRITE_TOKEN=...` line. Pull the token out of whatever came.
function extractBlobToken(raw) {
  const flat = String(raw || '').replace(/\s+/g, '');
  const m = /vercel_blob_rw_([A-Za-z0-9]+)_([A-Za-z0-9_-]+)/.exec(flat);
  return m ? { token: m[0], storeId: m[1] } : null;
}

const RW_RAW = String(process.env.BLOB_READ_WRITE_TOKEN || '');
const RW_PARSED = extractBlobToken(RW_RAW);
const RW_TOKEN = RW_PARSED ? RW_PARSED.token : '';
const STORE_ENV = cleanSecret(process.env.BLOB_STORE_ID);
const OIDC_TOKEN = cleanSecret(process.env.VERCEL_OIDC_TOKEN);

function storeFromToken(t) {
  const m = /vercel_blob_rw_([A-Za-z0-9]+)_[A-Za-z0-9_-]+/.exec(String(t || '').replace(/\s+/g, ''));
  return m ? m[1] : '';
}

// What the deployment actually has, for diagnosing from outside. No values.
function storageDiag() {
  return {
    token: !RW_RAW.trim() ? 'missing' : RW_TOKEN ? 'ok' : 'unusable',
    storeId: STORE_ENV ? 'present' : 'missing',
    oidc: OIDC_TOKEN ? 'present' : 'missing',
    access: accessMode || null,
  };
}

// Every credential the deployment has, best first. A hand-copied read-write
// token that is malformed or stale must not hide a working store connection.
function blobAuths() {
  const list = [];
  if (RW_TOKEN) list.push({ token: RW_TOKEN, storeId: RW_PARSED.storeId, kind: 'rw' });
  if (OIDC_TOKEN && STORE_ENV) list.push({ token: OIDC_TOKEN, storeId: STORE_ENV, kind: 'oidc' });
  return list;
}

function blobAuth() {
  const list = blobAuths();
  return list.length ? list[0] : null;
}

let accessMode = null; // 'private' | 'public', discovered on first use

function blobUrl(storeId, access, pathname) {
  return 'https://' + storeId + '.' + access + '.blob.vercel-storage.com/' + pathname;
}

async function blobReadText(pathname, ms) {
  const auths = blobAuths();
  if (!auths.length) {
    const e = new Error('storage_not_configured');
    e.code = 'storage_not_configured';
    throw e;
  }
  const modes = accessMode ? [accessMode] : ['private', 'public'];
  const problems = [];
  for (const a of auths) {
    for (const mode of modes) {
      const url = blobUrl(a.storeId, mode, pathname) + (mode === 'private' ? '?cache=0' : '?t=' + Date.now());
      try {
        const r = await fetch(url, {
          headers: { authorization: 'Bearer ' + a.token },
          signal: AbortSignal.timeout(ms || 6000),
        });
        if (r.status === 404) { problems.push('404'); continue; }
        if (!r.ok) { problems.push(a.kind + ':' + r.status); continue; }
        accessMode = mode;
        return await r.text();
      } catch (e) {
        problems.push(a.kind + ':net');
      }
    }
  }
  if (problems.every((x) => x === '404')) return null;
  const e = new Error('blob_read:' + problems.join(','));
  e.code = 'blob_read_failed';
  throw e;
}

async function blobWriteText(pathname, text) {
  const auths = blobAuths();
  if (!auths.length) {
    const e = new Error('storage_not_configured');
    e.code = 'storage_not_configured';
    throw e;
  }
  const modes = accessMode ? [accessMode] : ['private', 'public'];
  const problems = [];
  let last = null;
  for (const a of auths) {
  for (const mode of modes) {
    const url = 'https://vercel.com/api/blob/?pathname=' + encodeURIComponent(pathname);
    try {
      const r = await fetch(url, {
        method: 'PUT',
        headers: {
          authorization: 'Bearer ' + a.token,
          'x-api-version': '13',
          'x-vercel-blob-store-id': a.storeId,
          'x-vercel-blob-access': mode,
          'x-add-random-suffix': '0',
          'x-allow-overwrite': '1',
          'x-content-type': 'application/json; charset=utf-8',
          'content-type': 'application/json; charset=utf-8',
          'x-api-blob-request-id': a.storeId + ':' + Date.now() + ':' + Math.random().toString(16).slice(2),
          'x-api-blob-request-attempt': '0',
        },
        body: text,
        signal: AbortSignal.timeout(9000),
      });
      const body = await r.text();
      if (r.ok) { accessMode = mode; return true; }
      problems.push(a.kind + ':' + r.status);
      last = new Error('blob_write_' + r.status + ':' + body.slice(0, 160));
    } catch (e) {
      problems.push(a.kind + ':net');
      last = e;
    }
  }
  }
  const err = last || new Error('blob_write_failed');
  err.message = 'blob_write:' + problems.join(',') + ' ' + (last ? last.message : '');
  throw err;
}

// ---------------------------------------------------------------- notes document

function emptyDoc() {
  return { v: 1, updated: null, notes: [] };
}

async function readDoc() {
  const raw = await blobReadText(NOTES_PATH, 6000);
  if (!raw) return emptyDoc();
  try {
    const j = JSON.parse(raw);
    if (j && Array.isArray(j.notes)) return { v: 1, updated: j.updated || null, notes: j.notes };
  } catch (e) { /* corrupt: treat as empty rather than failing the page */ }
  return emptyDoc();
}

async function writeDoc(doc) {
  const out = { v: 1, updated: new Date().toISOString(), notes: doc.notes };
  await blobWriteText(NOTES_PATH, JSON.stringify(out));
  notesState.at = 0;
  docCache = { at: 0, doc: null };
  return out;
}

let docCache = { at: 0, doc: null };

async function readDocCached(ms) {
  if (docCache.at && Date.now() - docCache.at < (ms || 20000)) return docCache.doc;
  const doc = await readDoc();
  docCache = { at: Date.now(), doc };
  return doc;
}

function totalChars(notes) {
  return notes.reduce((n, x) => n + String(x.text || '').length, 0);
}

function newId() {
  return 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// ---------------------------------------------------------------- Google sign-in
// The browser gets an ID token from Google Identity Services; the server checks
// its signature against Google's published keys and records the account.

function sessionSecret() {
  const explicit = (process.env.SESSION_SECRET || '').trim();
  if (explicit) return explicit;
  return PASSWORD || '';
}

let jwksCache = { at: 0, keys: [] };

function b64url(input) {
  const s2 = String(input || '').replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(s2, 'base64');
}

async function googleKeys() {
  if (jwksCache.at && Date.now() - jwksCache.at < 3600 * 1000) return jwksCache.keys;
  const r = await fetch(JWKS_URL, { signal: AbortSignal.timeout(6000) });
  if (!r.ok) throw new Error('jwks_' + r.status);
  const j = await r.json();
  const keys = Array.isArray(j.keys) ? j.keys : [];
  if (!keys.length) throw new Error('jwks_empty');
  jwksCache = { at: Date.now(), keys };
  return keys;
}

async function verifyGoogleIdToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('bad_token');
  const header = JSON.parse(b64url(parts[0]).toString('utf8'));
  const payload = JSON.parse(b64url(parts[1]).toString('utf8'));
  if (header.alg !== 'RS256') throw new Error('bad_alg');
  const keys = await googleKeys();
  const jwk = keys.find((k) => k.kid && k.kid === header.kid) || keys[0];
  if (!jwk || !jwk.n || !jwk.e) throw new Error('no_key');
  const key = crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
  const ok = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), key, b64url(parts[2]));
  if (!ok) throw new Error('bad_signature');
  const now = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp < now - 60) throw new Error('expired');
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (GOOGLE_CLIENT_ID && aud.indexOf(GOOGLE_CLIENT_ID) < 0) throw new Error('bad_audience');
  if (payload.iss !== 'accounts.google.com' && payload.iss !== 'https://accounts.google.com') throw new Error('bad_issuer');
  if (payload.email_verified === false) throw new Error('email_unverified');
  if (!payload.sub) throw new Error('no_subject');
  return payload;
}

function userCookieValue(sub) {
  const mac = crypto.createHmac('sha256', sessionSecret()).update('user:' + sub).digest('hex');
  return encodeURIComponent(sub) + '.' + mac;
}

function userSubFromRequest(req) {
  if (!sessionSecret()) return null;
  const raw = parseCookies(req.headers && req.headers.cookie)[USER_COOKIE];
  if (!raw) return null;
  const i = raw.lastIndexOf('.');
  if (i < 1) return null;
  let sub = '';
  try { sub = decodeURIComponent(raw.slice(0, i)); } catch (e) { return null; }
  const want = crypto.createHmac('sha256', sessionSecret()).update('user:' + sub).digest('hex');
  return same(raw.slice(i + 1), want) ? sub : null;
}

// The library index (subjects, note titles, counts, excerpts) belongs to people
// who signed in, not to anyone holding the URL. The control page's admin cookie
// counts too, because that page reads the same two actions.
function isMember(req) {
  return isAuthed(req) || Boolean(userSubFromRequest(req));
}

async function readUsers() {
  const raw = await blobReadText(USERS_PATH, 6000);
  if (!raw) return { v: 1, updated: null, users: [] };
  try {
    const j = JSON.parse(raw);
    if (j && Array.isArray(j.users)) {
      const doc = { v: 1, updated: j.updated || null, users: j.users };
      if (j.nameReset !== 1) {
        // Names written before this rule cannot be trusted to be typed ones.
        doc.users.forEach((u) => { u.name = ''; u.typed = false; });
        doc.nameReset = 1;
        try { await writeUsers(doc); } catch (e) { /* read on regardless */ }
      }
      return doc;
    }
  } catch (e) { /* corrupt: start again rather than fail the sign-in */ }
  return { v: 1, updated: null, users: [] };
}

async function writeUsers(doc) {
  const out = { v: 1, updated: new Date().toISOString(), nameReset: 1, users: doc.users.slice(0, 1000) };
  await blobWriteText(USERS_PATH, JSON.stringify(out));
  return out;
}

// The name a person sees in the app is only ever the one they typed. The Google
// profile name is kept beside it for reference and never becomes the display
// name, so a new account is always asked, whatever its Google profile says.
async function recordUser(payload) {
  const now = new Date().toISOString();
  const doc = await readUsers();
  const found = doc.users.find((u) => u.sub === payload.sub);
  if (found) {
    found.gname = payload.name || found.gname || '';
    found.email = payload.email || found.email;
    found.picture = payload.picture || found.picture;
    found.lastAt = now;
    found.logins = (found.logins || 0) + 1;
  } else {
    doc.users.push({
      sub: payload.sub,
      name: '',
      typed: false,
      gname: payload.name || '',
      email: payload.email || '',
      picture: payload.picture || '',
      firstAt: now,
      lastAt: now,
      logins: 1,
    });
  }
  return writeUsers(doc);
}

// One time: older records hold names that came from a Google profile or from the
// old device-wide value, and there is no way to tell those from a typed name.
// They are cleared once, so every account is asked for its own name from here on.
function typedName(u) {
  return u && u.typed === true ? String(u.name || '').trim() : '';
}

// ---------------------------------------------------------------- app config
// Years, subjects and the subject-screen buttons live in their own document.
// When it is missing or empty the app keeps the list it already has.

const CONFIG_PATH = 'config/daftar-config.json';
const ROUTES = ['solve', 'summary', 'practice', 'chat', 'home'];

let configCache = { at: 0, cfg: null };

function cleanId(raw, fallback) {
  const id = String(raw || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
  return id || fallback;
}

function sanitizeConfig(input) {
  const src = input && typeof input === 'object' ? input : {};
  const out = { v: 1, updated: new Date().toISOString(), years: [], subjects: [], tools: [] };

  const years = Array.isArray(src.years) ? src.years.slice(0, 12) : [];
  years.forEach((y, i) => {
    const name = String((y && y.name) || '').trim().slice(0, 40);
    if (!name) return;
    out.years.push({ id: cleanId(y && y.id, 'y' + (i + 1) + Math.random().toString(36).slice(2, 5)), name });
  });
  const yearIds = out.years.map((y) => y.id);

  const subjects = Array.isArray(src.subjects) ? src.subjects.slice(0, 60) : [];
  subjects.forEach((sub, i) => {
    const name = String((sub && sub.name) || '').trim().slice(0, 60);
    if (!name) return;
    const want = String((sub && sub.yearId) || '');
    out.subjects.push({
      id: cleanId(sub && sub.id, 's' + (i + 1) + Math.random().toString(36).slice(2, 5)),
      name,
      yearId: yearIds.indexOf(want) > -1 ? want : yearIds[0] || '',
    });
  });

  const tools = Array.isArray(src.tools) ? src.tools.slice(0, 8) : [];
  tools.forEach((t, i) => {
    const label = String((t && t.label) || '').trim().slice(0, 30);
    if (!label) return;
    out.tools.push({
      id: cleanId(t && t.id, 't' + (i + 1) + Math.random().toString(36).slice(2, 5)),
      label,
      sub: String((t && t.sub) || '').trim().slice(0, 30),
      goto: ROUTES.indexOf(String((t && t.goto) || '')) > -1 ? String(t.goto) : 'solve',
    });
  });

  return out;
}

async function readConfig() {
  if (configCache.at && Date.now() - configCache.at < 20000) return configCache.cfg;
  const raw = await blobReadText(CONFIG_PATH, 6000);
  let cfg = null;
  if (raw) {
    try {
      const j = JSON.parse(raw);
      if (j && Array.isArray(j.subjects)) cfg = j;
    } catch (e) { /* corrupt: fall back to the page's own list */ }
  }
  configCache = { at: Date.now(), cfg };
  return cfg;
}

async function writeConfig(cfg) {
  await blobWriteText(CONFIG_PATH, JSON.stringify(cfg));
  configCache = { at: Date.now(), cfg };
  return cfg;
}

// ---------------------------------------------------------------- notes for the chat

const STOP = new Set((
  'من في علي على عن ان انا أنا هو هي ما ماذا ازاي إزاي ليه لماذا امتى هل يا و او أو ثم قد لا لم لن هذا هذه ذلك تلك التي الذي اللي كل مع لو كان كانت بين عند ولا بس كده كدا ده دي هما احنا انتم انت انتي ' +
  'the a an is are was were what how why when who which of to in on for and or do does did it this that'
).split(/\s+/).filter(Boolean));

function normalize(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[إأآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function queryTokens(q) {
  const out = [];
  for (const t of normalize(q).split(' ')) {
    if (t.length < 2) continue;
    if (STOP.has(t)) continue;
    if (out.indexOf(t) < 0) out.push(t);
    if (out.length >= 12) break;
  }
  return out;
}

function countOcc(hay, needle) {
  let n = 0;
  let i = hay.indexOf(needle);
  while (i >= 0 && n < 4) { n += 1; i = hay.indexOf(needle, i + needle.length); }
  return n;
}

function chunkNote(note) {
  const title = String(note.title || 'مذكرة').slice(0, 120);
  const subject = String(note.subject || 'عام').slice(0, 40);
  const text = String(note.text || '');
  const chunks = [];
  const parts = text.split(/\n\s*\n/);
  let buf = '';
  const push = () => {
    const t = buf.trim();
    if (t.length > 40) chunks.push({ title, subject, text: t.slice(0, 1400) });
    buf = '';
  };
  for (const p of parts) {
    if ((buf + '\n\n' + p).length > 1100) {
      push();
      if (p.length > 1100) {
        for (let i = 0; i < p.length; i += 1000) {
          const t = p.slice(i, i + 1100).trim();
          if (t.length > 40) chunks.push({ title, subject, text: t });
        }
      } else {
        buf = p;
      }
    } else {
      buf = buf ? buf + '\n\n' + p : p;
    }
    if (chunks.length > 3000) break;
  }
  push();
  return chunks;
}

let notesState = { at: 0, chunks: [] };

async function loadChunks() {
  if (notesState.at && Date.now() - notesState.at < 90000) return notesState.chunks;
  const doc = await readDoc();
  const chunks = [];
  for (const n of doc.notes) {
    for (const c of chunkNote(n)) {
      chunks.push({ title: c.title, subject: c.subject, text: c.text, low: normalize(c.title + ' ' + c.text) });
      if (chunks.length > 3000) break;
    }
    if (chunks.length > 3000) break;
  }
  notesState = { at: Date.now(), chunks };
  return chunks;
}

async function notesFor(question, maxChars, maxChunks, subject) {
  if (!blobAuth()) return [];
  const qs = queryTokens(question);
  if (!qs.length) return [];
  const chunks = await loadChunks();
  if (!chunks.length) return [];
  const want = String(subject || '').trim();
  const mine = want ? chunks.filter((c) => c.subject === want) : chunks;
  const score = (pool) => {
    const out = [];
    for (const c of pool) {
      let sc = 0;
      for (const t of qs) {
        const n = countOcc(c.low, t);
        if (n) sc += 1 + Math.min(n - 1, 3) * 0.35;
      }
      if (sc > 0) out.push({ c, score: sc });
    }
    return out;
  };
  let scored = score(mine);
  if (!scored.length && mine !== chunks) scored = score(chunks);
  if (!scored.length) return [];
  scored.sort((a, b) => b.score - a.score);
  const limitChars = maxChars || 6500;
  const limitChunks = maxChunks || 6;
  const out = [];
  let total = 0;
  for (const s of scored) {
    if (out.length >= limitChunks) break;
    if (total + s.c.text.length > limitChars) continue;
    out.push({ title: s.c.title, text: s.c.text });
    total += s.c.text.length;
  }
  return out;
}

// Chunks spread across one subject's material, for a whole-subject activity like
// a quiz. notesFor() scores against a question, so it clusters; this walks the
// material evenly instead, so questions cover the book and not one keyword.
async function notesSpread(subject, maxChars, maxChunks) {
  if (!blobAuth()) return [];
  const chunks = await loadChunks();
  if (!chunks.length) return [];
  const want = String(subject || '').trim();
  const mine = want ? chunks.filter((c) => c.subject === want) : chunks;
  const pool = mine.length ? mine : chunks;
  const limitChars = maxChars || 6000;
  const limitChunks = maxChunks || 6;
  const step = Math.max(1, Math.floor(pool.length / limitChunks));
  const out = [];
  let total = 0;
  for (let i = 0; i < pool.length && out.length < limitChunks; i += step) {
    const c = pool[i];
    if (total + c.text.length > limitChars) continue;
    out.push({ title: c.title, text: c.text });
    total += c.text.length;
  }
  return out;
}

// ---------------------------------------------------------------- OCR (Gemini vision)

async function ocrImage(dataUrl, deadline) {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || ''));
  if (!m) throw new Error('bad_image');
  const mimeType = m[1];
  const data = m[2].replace(/\s+/g, '');
  if (data.length < 100) throw new Error('bad_image');
  const prompt = [
    'استخرج كل النص المكتوب في الصورة زي ما هو بالظبط.',
    'لو النص عربي اكتبه عربي، ولو إنجليزي اكتبه إنجليزي.',
    'حافظ على ترتيب السطور والقوايم والأرقام والمعادلات.',
    'لو فيه جدول، اكتبه سطور متتابعة.',
    'اكتب النص بس، من غير أي تعليق أو مقدمة أو عنوان من عندك.',
  ].join('\n');
  let last = null;
  for (const model of MODELS) {
    const left = deadline - Date.now();
    if (left < 2000) break;
    try {
      const r = await fetch(GEMINI_API + '/models/' + encodeURIComponent(model) + ':generateContent', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': GEMINI_KEY },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }, { inlineData: { mimeType, data } }] }],
          generationConfig: { temperature: 0, maxOutputTokens: 6000 },
        }),
        signal: AbortSignal.timeout(Math.max(3000, left)),
      });
      const text = await r.text();
      if (!r.ok) {
        let msg = 'HTTP ' + r.status;
        try { msg = JSON.parse(text).error.message || msg; } catch (e) { /* keep */ }
        const err = new Error(msg);
        err.status = r.status;
        throw err;
      }
      const j = JSON.parse(text);
      const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
      const out = parts.map((p) => p.text || '').join('').trim();
      if (!out) throw new Error('empty_ocr');
      return out;
    } catch (e) {
      last = e;
      if (e.status !== 429 && e.status !== 503 && e.status !== 404) break;
    }
  }
  throw last || new Error('ocr_failed');
}

// ---------------------------------------------------------------- handler

module.exports = async function handler(req, res) {
  let url;
  try { url = new URL(req.url || '/', 'https://daftar.local'); } catch (e) { url = new URL('https://daftar.local/'); }
  const action = (url.searchParams.get('action') || '').trim();
  const method = (req.method || 'GET').toUpperCase();

  if (action === 'session') {
    return json(res, 200, {
      ok: true,
      authed: isAuthed(req),
      configured: { password: Boolean(PASSWORD), storage: Boolean(blobAuth()) },
      diag: storageDiag(),
    });
  }

  if (action === 'login') {
    if (method !== 'POST') return json(res, 405, { error: 'method' });
    if (!PASSWORD) return json(res, 500, { error: 'no_password' });
    const ip = clientIp(req);
    if (!loginAllowed(ip)) {
      return json(res, 429, {
        error: 'too_many',
        detail: 'ناس كتير بتسجّل دخول من الشبكة دي في نفس اللحظة. استنى دقيقة وجرّب تاني.',
      });
    }
    const body = await readBody(req);
    if (!body || typeof body.password !== 'string') return json(res, 400, { error: 'bad_request' });
    if (!same(body.password.trim(), PASSWORD)) {
      await new Promise((r) => setTimeout(r, 400));
      return json(res, 401, { error: 'unauthorized' });
    }
    loginHits.delete(ip);
    res.setHeader('set-cookie', COOKIE + '=' + sessionToken() + '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + COOKIE_MAX_AGE);
    return json(res, 200, { ok: true });
  }

  if (action === 'logout') {
    res.setHeader('set-cookie', COOKIE + '=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0');
    return json(res, 200, { ok: true });
  }

  // Public: the app's subject screens show which notes exist. Titles and a
  // short excerpt only; the full text never leaves the server.
  if (action === 'notes') {
    if (!isMember(req)) return json(res, 401, { error: 'unauthorized' });
    try {
      const doc = await readDocCached(20000);
      const want = String(url.searchParams.get('subject') || '').trim();
      const wantId = String(url.searchParams.get('subjectId') || '').trim();
      const matches = (n) => {
        if (wantId && String(n.subjectId || '') === wantId) return true;
        if (want && String(n.subject || 'عام') === want) return true;
        return false;
      };
      const counts = {};
      const countsById = {};
      for (const n of doc.notes) {
        const key = String(n.subject || 'عام');
        counts[key] = (counts[key] || 0) + 1;
        if (n.subjectId) countsById[n.subjectId] = (countsById[n.subjectId] || 0) + 1;
      }
      const notes = doc.notes
        .filter((n) => (!want && !wantId ? true : matches(n)))
        .map((n) => ({
          title: n.title || 'مذكرة',
          subject: String(n.subject || 'عام'),
          subjectId: n.subjectId || '',
          chars: String(n.text || '').length,
          excerpt: String(n.text || '').replace(/\s+/g, ' ').trim().slice(0, 160),
          at: n.at || null,
        }));
      return json(res, 200, { ok: true, subject: want || null, subjectId: wantId || null, counts, countsById, total: doc.notes.length, notes });
    } catch (e) {
      console.error('public notes failed: ' + (e && e.message));
      return json(res, 200, { ok: false, counts: {}, total: 0, notes: [], why: String((e && e.message) || 'error').slice(0, 90) });
    }
  }

  // Public: who is signed in, and what the page needs to draw the button.
  if (action === 'me') {
    const sub = userSubFromRequest(req);
    let user = null;
    if (sub) {
      user = { name: '', email: '', picture: '' };
      try {
        const doc = await readUsers();
        const u = doc.users.find((x) => x.sub === sub);
        if (u) user = { name: typedName(u), email: u.email || '', picture: u.picture || '' };
      } catch (e) { /* keep the session even if the list is unreadable */ }
    }
    return json(res, 200, {
      ok: true,
      user,
      googleClientId: GOOGLE_CLIENT_ID || null,
      googleReady: Boolean(GOOGLE_CLIENT_ID && sessionSecret()),
    });
  }

  // Public: the signed-in person types their own display name once, and the app
  // greets them with it from then on. Scoped to their own session cookie.
  if (action === 'name') {
    if (method !== 'POST') return json(res, 405, { error: 'method' });
    const sub = userSubFromRequest(req);
    if (!sub) return json(res, 401, { error: 'no_user' });
    const body = await readBody(req);
    if (!body) return json(res, 400, { error: 'bad_request' });
    const name = String(body.name || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    if (!name) return json(res, 400, { error: 'empty_name' });
    try {
      const doc = await readUsers();
      let u = doc.users.find((x) => x.sub === sub);
      if (!u) {
        // The sign-in record is written at auth time; if that failed, the name
        // they just typed must still land on the server.
        u = { sub, name: '', typed: false, gname: '', email: '', picture: '', firstAt: new Date().toISOString(), logins: 0 };
        doc.users.push(u);
      }
      u.name = name;
      u.typed = true;
      await writeUsers(doc);
      return json(res, 200, { ok: true, name });
    } catch (e) {
      console.error('name save failed: ' + e.message);
      return json(res, 503, { error: 'storage' });
    }
  }

  // Public: exchange a Google ID token for a session and record the account.
  if (action === 'auth') {
    if (method !== 'POST') return json(res, 405, { error: 'method' });
    if (!GOOGLE_CLIENT_ID) return json(res, 400, { error: 'google_not_configured' });
    if (!sessionSecret()) return json(res, 500, { error: 'no_secret' });
    const ip = clientIp(req);
    if (!loginAllowed(ip)) return json(res, 429, { error: 'too_many' });
    const body = await readBody(req);
    if (!body || typeof body.credential !== 'string') return json(res, 400, { error: 'bad_request' });
    let payload;
    try {
      payload = await verifyGoogleIdToken(body.credential);
    } catch (e) {
      console.error('google auth failed: ' + e.message);
      return json(res, 401, { error: 'bad_token', detail: 'الدخول ماكملش. جرّب تاني.' });
    }
    if (!loginAllowedFor(payload.sub)) {
      return json(res, 429, {
        error: 'too_many_account',
        detail: 'الحساب ده بيسجّل دخول كتير في وقت قصير. استنى شوية وجرّب تاني.',
      });
    }
    try {
      await recordUser(payload);
    } catch (e) {
      console.error('could not record the user: ' + e.message);
    }
    res.setHeader('set-cookie', USER_COOKIE + '=' + userCookieValue(payload.sub) + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + COOKIE_MAX_AGE);
    let shown = '';
    try {
      const doc = await readUsers();
      shown = typedName(doc.users.find((x) => x.sub === payload.sub));
    } catch (e) { /* the page asks /me anyway */ }
    return json(res, 200, { ok: true, user: { name: shown, email: payload.email || '', picture: payload.picture || '' } });
  }

  if (action === 'user-logout') {
    res.setHeader('set-cookie', USER_COOKIE + '=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
    return json(res, 200, { ok: true });
  }

  // A student reports a problem from inside the app. It lands in the store the
  // admin page reads; no email, no third party.
  if (action === 'feedback') {
    if (method !== 'POST') return json(res, 405, { error: 'method' });
    const sub = userSubFromRequest(req);
    if (!sub) return json(res, 401, { error: 'no_user' });
    if (!feedbackAllowed(sub)) {
      return json(res, 429, { error: 'too_many', detail: 'وصلتنا رسايل كتير منك دلوقتي. جرّب بعد شوية.' });
    }
    const body = await readBody(req);
    if (!body) return json(res, 400, { error: 'bad_request' });
    const message = String(body.message || '').trim().replace(/\s+/g, ' ').slice(0, 800);
    if (!message) return json(res, 400, { error: 'empty' });
    const entry = {
      at: new Date().toISOString(),
      sub,
      name: String(body.name || '').trim().slice(0, 60),
      email: '',
      where: String(body.where || '').trim().slice(0, 80),
      last: String(body.last || '').trim().slice(0, 300),
      message,
      ua: String((req.headers && req.headers['user-agent']) || '').slice(0, 120),
    };
    try {
      const doc = await readUsers();
      const u = doc.users.find((x) => x.sub === sub);
      if (u) entry.email = u.email || '';
    } catch (e) { /* the report still goes in */ }
    try {
      const raw = await blobReadText(FEEDBACK_PATH, 8000);
      let list = [];
      try { list = raw ? (JSON.parse(raw).items || []) : []; } catch (e) { list = []; }
      list.unshift(entry);
      await blobWriteText(FEEDBACK_PATH, JSON.stringify({ v: 1, items: list.slice(0, 200) }));
      return json(res, 200, { ok: true });
    } catch (e) {
      console.error('feedback write failed: ' + e.message);
      return json(res, 503, { error: 'storage', detail: 'مش قادر أوصل للسيرفر دلوقتي. جرّب تاني.' });
    }
  }

  // What the chapter parser actually finds in every subject, and how much of
  // each note it leaves uncovered. Password only: it is about the material.
  if (action === 'chapters-report') {
    if (!isAuthed(req)) return json(res, 401, { error: 'unauthorized' });
    let ask = null;
    try { ask = require('./ask.js'); } catch (e) { ask = null; }
    const scan = ask && typeof ask.chapterScan === 'function' ? ask.chapterScan
      : ask && typeof ask.deriveChapters === 'function' ? ask.deriveChapters : null;
    if (!scan) return json(res, 200, { ok: false, why: 'parser unavailable' });
    try {
      const doc = await readDoc();
      const bySubject = new Map();
      (doc.notes || []).forEach((n) => {
        const sub = String(n.subject || 'عام');
        if (!bySubject.has(sub)) bySubject.set(sub, []);
        bySubject.get(sub).push(n);
      });
      const out = [];
      bySubject.forEach((notes, subject) => {
        let text = '';
        notes.forEach((n) => { text += `\n\n=== مذكرة: ${n.title || ''} ===\n\n` + String(n.text || ''); });
        const d = scan(text) || {};
        const chapters = (d.chapters || []).map((c) => ({
          title: c.title,
          chars: c.chars,
          pages: Math.max(1, Math.round(c.chars / 1800)),
        }));
        const total = text.length;
        const covered = typeof d.coveredChars === 'number'
          ? d.coveredChars : chapters.reduce((a, c) => a + c.chars, 0);
        out.push({
          subject,
          notes: notes.map((n) => ({ title: n.title || '', chars: String(n.text || '').length, at: n.at || '' })),
          totalChars: total,
          from: d.from || 'none',
          chapters,
          coveredChars: covered,
          coverage: total ? Math.round((covered / total) * 100) : 0,
          headChars: d.headChars || 0,
          tailChars: d.tailChars || 0,
          gaps: (d.gaps || []).map((g) => ({ chars: g.chars, text: String(g.text || '').slice(0, 160) })),
          folded: (d.dropped || []).map((x) => x.title),
        });
      });
      out.sort((a, b) => b.totalChars - a.totalChars);
      return json(res, 200, { ok: true, subjects: out });
    } catch (e) {
      return json(res, 200, { ok: false, why: String(e.message || 'error').slice(0, 90) });
    }
  }

  // The admin page lists them. Password session only: these are students' words.
  if (action === 'feedback-list') {
    if (!isAuthed(req)) return json(res, 401, { error: 'unauthorized' });
    try {
      const raw = await blobReadText(FEEDBACK_PATH, 8000);
      let items = [];
      try { items = raw ? (JSON.parse(raw).items || []) : []; } catch (e) { items = []; }
      return json(res, 200, { ok: true, items: items.slice(0, 100) });
    } catch (e) {
      return json(res, 200, { ok: false, items: [], why: String(e.message || 'error').slice(0, 80) });
    }
  }

  // Public: years, subjects and the subject-screen buttons.
  if (action === 'config') {
    if (!isMember(req)) return json(res, 401, { error: 'unauthorized' });
    try {
      const cfg = await readConfig();
      return json(res, 200, { ok: true, config: cfg });
    } catch (e) {
      console.error('public config failed: ' + (e && e.message));
      return json(res, 200, { ok: false, config: null, why: String((e && e.message) || 'error').slice(0, 90) });
    }
  }

  if (!isAuthed(req)) return json(res, 401, { error: 'unauthorized' });

  try {
    if (action === 'list') {
      const doc = await readDoc();
      return json(res, 200, {
        ok: true,
        notes: doc.notes.map((n) => ({ id: n.id, title: n.title, subject: String(n.subject || 'عام'), subjectId: n.subjectId || '', chars: String(n.text || '').length, at: n.at || null })),
        total: totalChars(doc.notes),
      });
    }

    if (action === 'save') {
      if (method !== 'POST') return json(res, 405, { error: 'method' });
      const body = await readBody(req);
      if (!body) return json(res, 400, { error: 'bad_request' });
      const text = String(body.text || '').trim();
      const title = String(body.title || '').trim().slice(0, 120) || 'مذكرة';
      const subject = String(body.subject || '').trim().slice(0, 40) || 'عام';
      const subjectId = String(body.subjectId || '').trim().slice(0, 24);
      if (text.length < 20) return json(res, 400, { error: 'empty_text' });
      if (text.length > MAX_NOTE_CHARS) return json(res, 413, { error: 'too_big' });
      const doc = await readDoc();
      const id = String(body.id || '').trim();
      const existing = id ? doc.notes.find((n) => n.id === id) : null;
      const others = doc.notes.filter((n) => n !== existing);
      const nextTotal = totalChars(others) + text.length;
      if (nextTotal > MAX_TOTAL_CHARS) return json(res, 413, { error: 'too_large_total' });
      const note = { id: existing ? existing.id : newId(), title, subject, subjectId, text, at: new Date().toISOString() };
      const notes = existing ? doc.notes.map((n) => (n.id === existing.id ? note : n)) : doc.notes.concat([note]);
      const saved = await writeDoc({ notes });
      return json(res, 200, {
        ok: true,
        id: note.id,
        notes: saved.notes.map((n) => ({ id: n.id, title: n.title, subject: String(n.subject || 'عام'), subjectId: n.subjectId || '', chars: String(n.text || '').length, at: n.at || null })),
        total: totalChars(saved.notes),
      });
    }

    if (action === 'users') {
      try {
        const doc = await readUsers();
        const users = doc.users
          .slice()
          .sort((a, b) => String(b.firstAt || '').localeCompare(String(a.firstAt || '')))
          .map((u) => ({ name: u.name || '', email: u.email || '', firstAt: u.firstAt || null, lastAt: u.lastAt || null, logins: u.logins || 0 }));
        return json(res, 200, { ok: true, total: users.length, users });
      } catch (e) {
        return json(res, 200, { ok: false, total: 0, users: [], error: 'storage' });
      }
    }

    if (action === 'config-save') {
      if (method !== 'POST') return json(res, 405, { error: 'method' });
      const body = await readBody(req);
      if (!body) return json(res, 400, { error: 'bad_request' });
      const cfg = sanitizeConfig(body.config || body);
      if (!cfg.years.length && !cfg.subjects.length) return json(res, 400, { error: 'empty_config' });
      const saved = await writeConfig(cfg);
      return json(res, 200, { ok: true, config: saved });
    }

    if (action === 'delete') {
      if (method !== 'POST') return json(res, 405, { error: 'method' });
      const body = await readBody(req);
      if (!body) return json(res, 400, { error: 'bad_request' });
      const id = String(body.id || '').trim();
      const doc = await readDoc();
      const notes = doc.notes.filter((n) => n.id !== id);
      const saved = await writeDoc({ notes });
      return json(res, 200, {
        ok: true,
        notes: saved.notes.map((n) => ({ id: n.id, title: n.title, subject: String(n.subject || 'عام'), subjectId: n.subjectId || '', chars: String(n.text || '').length, at: n.at || null })),
        total: totalChars(saved.notes),
      });
    }

    if (action === 'ocr') {
      if (method !== 'POST') return json(res, 405, { error: 'method' });
      if (!GEMINI_KEY) return json(res, 500, { error: 'missing_key' });
      const body = await readBody(req);
      if (!body) return json(res, 400, { error: 'bad_request' });
      const started = Date.now();
      try {
        const text = await ocrImage(body.image, started + 45000);
        return json(res, 200, { ok: true, text, ms: Date.now() - started });
      } catch (e) {
        console.error('ocr failed: ' + (e && e.message));
        return json(res, 502, { error: 'ocr_failed', detail: (e && e.message) || '' });
      }
    }

    return json(res, 400, { error: 'unknown_action' });
  } catch (e) {
    const code = e && e.code === 'storage_not_configured' ? 'storage_not_configured' : 'server_error';
    console.error('admin failed action=' + action + ' ' + (e && e.message));
    return json(res, code === 'storage_not_configured' ? 503 : 500, { error: code, detail: (e && e.message) || '' });
  }
};

// The full text of a subject's notes, for the chapter work: every note with its
// title and text, plus a version that changes whenever the material changes, so
// a cached chapter list or summary is thrown away when a note is re-uploaded.
async function notesFull(subject) {
  if (!blobAuth()) return { notes: [], version: 'none' };
  const doc = await readDoc();
  const want = String(subject || '').trim();
  const mine = (doc.notes || []).filter((n) => !want || String(n.subject || '') === want);
  const notes = mine.map((n) => ({
    id: String(n.id || ''),
    title: String(n.title || 'مذكرة').slice(0, 120),
    subject: String(n.subject || ''),
    text: String(n.text || ''),
    at: String(n.at || ''),
  }));
  const version = crypto
    .createHash('sha1')
    .update(notes.map((n) => n.id + ':' + n.title + ':' + n.text.length + ':' + n.at).join('|'))
    .digest('hex')
    .slice(0, 12);
  return { notes, version };
}

module.exports.notesFull = notesFull;
module.exports.notesFor = notesFor;
// /api/ask reuses the session check and the blob store from here, so there is
// one implementation of each in the deployment.
module.exports.userSubFromRequest = userSubFromRequest;
module.exports.blobReadText = blobReadText;
module.exports.blobWriteText = blobWriteText;
module.exports.blobAuth = blobAuth;
module.exports.notesSpread = notesSpread;
// The app's /api/ask reuses this same vision call for photo input, so there is
// one OCR path in the deployment, not two.
module.exports.ocrImage = ocrImage;
