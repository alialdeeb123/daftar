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
const MAX_NOTE_CHARS = 100000;
const MAX_TOTAL_CHARS = 500000;
const MAX_BODY_CHARS = 3000000;
const MODELS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-flash-latest'];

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
function loginAllowed(ip) {
  const now = Date.now();
  const rec = loginHits.get(ip) || { n: 0, t: now };
  if (now - rec.t > 10 * 60 * 1000) { rec.n = 0; rec.t = now; }
  rec.n += 1;
  loginHits.set(ip, rec);
  return rec.n <= 15;
}

// ---------------------------------------------------------------- blob store
// Vercel Blob over plain fetch: no SDK, no package.json, no build step.

const RW_TOKEN = (process.env.BLOB_READ_WRITE_TOKEN || '').trim();
const STORE_ENV = (process.env.BLOB_STORE_ID || '').trim();
const OIDC_TOKEN = (process.env.VERCEL_OIDC_TOKEN || '').trim();

function storeFromToken(t) {
  const p = String(t || '').split('_');
  return p.length >= 4 ? p[3] : '';
}

function blobAuth() {
  if (RW_TOKEN) {
    const storeId = storeFromToken(RW_TOKEN);
    if (storeId) return { token: RW_TOKEN, storeId };
  }
  if (OIDC_TOKEN && STORE_ENV) return { token: OIDC_TOKEN, storeId: STORE_ENV };
  return null;
}

let accessMode = null; // 'private' | 'public', discovered on first use

function blobUrl(storeId, access, pathname) {
  return 'https://' + storeId + '.' + access + '.blob.vercel-storage.com/' + pathname;
}

async function blobReadText(pathname, ms) {
  const a = blobAuth();
  if (!a) { const e = new Error('storage_not_configured'); e.code = 'storage_not_configured'; throw e; }
  const modes = accessMode ? [accessMode] : ['private', 'public'];
  let last = null;
  for (const mode of modes) {
    const url = blobUrl(a.storeId, mode, pathname) + (mode === 'private' ? '?cache=0' : '?t=' + Date.now());
    try {
      const r = await fetch(url, {
        headers: { authorization: 'Bearer ' + a.token },
        signal: AbortSignal.timeout(ms || 6000),
      });
      if (r.status === 404) { last = new Error('not_found'); continue; }
      if (!r.ok) { last = new Error('blob_read_' + r.status); continue; }
      accessMode = mode;
      return await r.text();
    } catch (e) { last = e; }
  }
  if (last && last.message === 'not_found') return null;
  throw last || new Error('blob_read_failed');
}

async function blobWriteText(pathname, text) {
  const a = blobAuth();
  if (!a) { const e = new Error('storage_not_configured'); e.code = 'storage_not_configured'; throw e; }
  const modes = accessMode ? [accessMode] : ['private', 'public'];
  let last = null;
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
      last = new Error('blob_write_' + r.status + ':' + body.slice(0, 160));
    } catch (e) { last = e; }
  }
  throw last || new Error('blob_write_failed');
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
    if (chunks.length > 600) break;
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
      if (chunks.length > 600) break;
    }
    if (chunks.length > 600) break;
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
    });
  }

  if (action === 'login') {
    if (method !== 'POST') return json(res, 405, { error: 'method' });
    if (!PASSWORD) return json(res, 500, { error: 'no_password' });
    const ip = clientIp(req);
    if (!loginAllowed(ip)) return json(res, 429, { error: 'too_many' });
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
    try {
      const doc = await readDocCached(20000);
      const want = String(url.searchParams.get('subject') || '').trim();
      const counts = {};
      for (const n of doc.notes) {
        const key = String(n.subject || 'عام');
        counts[key] = (counts[key] || 0) + 1;
      }
      const notes = doc.notes
        .filter((n) => !want || String(n.subject || 'عام') === want)
        .map((n) => ({
          title: n.title || 'مذكرة',
          subject: String(n.subject || 'عام'),
          chars: String(n.text || '').length,
          excerpt: String(n.text || '').replace(/\s+/g, ' ').trim().slice(0, 160),
          at: n.at || null,
        }));
      return json(res, 200, { ok: true, subject: want || null, counts, total: doc.notes.length, notes });
    } catch (e) {
      console.error('public notes failed: ' + (e && e.message));
      return json(res, 200, { ok: false, counts: {}, total: 0, notes: [] });
    }
  }

  if (!isAuthed(req)) return json(res, 401, { error: 'unauthorized' });

  try {
    if (action === 'list') {
      const doc = await readDoc();
      return json(res, 200, {
        ok: true,
        notes: doc.notes.map((n) => ({ id: n.id, title: n.title, subject: String(n.subject || 'عام'), chars: String(n.text || '').length, at: n.at || null })),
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
      if (text.length < 20) return json(res, 400, { error: 'empty_text' });
      if (text.length > MAX_NOTE_CHARS) return json(res, 413, { error: 'too_big' });
      const doc = await readDoc();
      const id = String(body.id || '').trim();
      const existing = id ? doc.notes.find((n) => n.id === id) : null;
      const others = doc.notes.filter((n) => n !== existing);
      const nextTotal = totalChars(others) + text.length;
      if (nextTotal > MAX_TOTAL_CHARS) return json(res, 413, { error: 'too_large_total' });
      const note = { id: existing ? existing.id : newId(), title, subject, text, at: new Date().toISOString() };
      const notes = existing ? doc.notes.map((n) => (n.id === existing.id ? note : n)) : doc.notes.concat([note]);
      const saved = await writeDoc({ notes });
      return json(res, 200, {
        ok: true,
        id: note.id,
        notes: saved.notes.map((n) => ({ id: n.id, title: n.title, subject: String(n.subject || 'عام'), chars: String(n.text || '').length, at: n.at || null })),
        total: totalChars(saved.notes),
      });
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
        notes: saved.notes.map((n) => ({ id: n.id, title: n.title, subject: String(n.subject || 'عام'), chars: String(n.text || '').length, at: n.at || null })),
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

module.exports.notesFor = notesFor;
