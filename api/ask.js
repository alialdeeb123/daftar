// Daftar — Vercel serverless endpoint for the chat screen.
// The page at / posts here; the Gemini key lives only in the Vercel environment
// (GEMINI_API_KEY) and is never sent to the browser.
//
// Contract: POST /api/ask {question, subject, sources?} -> {answer, source, model}
//
// Notes uploaded through the control page (/api/admin) live in Vercel Blob.
// If any of them match the question, their excerpts are added to the sources
// before the model is called. If the notes are missing or the store is not
// configured, the chat answers exactly as it did before.

const API = 'https://generativelanguage.googleapis.com/v1beta';
const KEY = (process.env.GEMINI_API_KEY || '').trim();

// Tried in order. A model that answers is remembered; 503/429 means "busy, try the
// next one"; 404 means "gone for this key", so it is dropped for the rest of the warm instance.
const CANDIDATES = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-flash-latest'];
let goodModel = null;

// Vercel's default function limit is short, so the whole request has a hard budget.
const BUDGET_MS = Number(process.env.ASK_BUDGET_MS || 9000);

// The control page module also owns the notes lookup. It is required lazily so a
// problem there can never stop the chat from answering.
let notesModule = null;
function getNotesModule() {
  if (!notesModule) {
    try {
      const mod = require('./admin.js');
      if (mod && typeof mod.notesFor === 'function') notesModule = mod;
    } catch (e) {
      console.error('notes module unavailable: ' + e.message);
    }
  }
  return notesModule;
}

function systemPrompt(subject) {
  return [
    'أنت مساعد دراسي لطلبة كلية التجارة، جامعة قنا. اللغة: عربي مصري بسيط وواضح.',
    'الطالب في سنة تانية. اشرح بجمل قصيرة، وبمثال من الحياة لو ينفع.',
    subject ? `المادة الحالية: ${subject}.` : '',
    'قواعد صارمة:',
    '1) ما تنسبش إجابتك لمذكرة محاضرة أو لكتاب أو لصفحة إلا لو النص ده مرفق فعلاً مع السؤال في حقل المصادر. لو مفيش مصادر، قول إن ده شرح عام.',
    '2) ما تخترعش أرقام أو أسماء مراجع أو صفحات.',
    '3) لو السؤال مش واضح، اسأل سؤال توضيحي قصير بدل ما تخمن.',
    '4) لو السؤال خارج مواد التجارة، قول إن ده خارج نطاقك.',
    '5) لو استخدمت نص من المصادر المرفقة، حط اسم المصدر في حقل "source" زي ما هو مكتوب.',
    'ردّك في صيغة JSON بالشكل ده بالظبط: {"answer": "نص الإجابة", "source": "اسم المصدر أو null"}',
  ]
    .filter(Boolean)
    .join('\n');
}

function userPrompt(question, sources) {
  if (Array.isArray(sources) && sources.length) {
    const ctx = sources
      .map((s, i) => `[${i + 1}] ${s.title || 'مصدر'}\n${s.text || ''}`)
      .join('\n\n');
    return `المصادر:\n${ctx}\n\nسؤال الطالب: ${question}`;
  }
  return `سؤال الطالب: ${question}`;
}

function parseModelJson(text) {
  const t = String(text || '').trim();
  const cleaned = t.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    const j = JSON.parse(cleaned);
    if (j && typeof j.answer === 'string') {
      return { answer: j.answer, source: typeof j.source === 'string' && j.source.trim() ? j.source.trim() : null };
    }
  } catch {
    /* not JSON: use the text as the answer */
  }
  return { answer: t, source: null };
}

function json(res, code, obj) {
  res.statusCode = code;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(obj));
}

async function callModel(model, question, subject, sources, ms) {
  const body = {
    systemInstruction: { parts: [{ text: systemPrompt(subject) }] },
    contents: [{ role: 'user', parts: [{ text: userPrompt(question, sources) }] }],
    generationConfig: { temperature: 0.4, maxOutputTokens: 1200, responseMimeType: 'application/json' },
  };
  const r = await fetch(`${API}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': KEY },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Math.max(1500, ms)),
  });
  const text = await r.text();
  if (!r.ok) {
    let msg = `HTTP ${r.status}`;
    try {
      msg = JSON.parse(text).error?.message || msg;
    } catch {}
    const err = new Error(msg);
    err.status = r.status;
    throw err;
  }
  const j = JSON.parse(text);
  const parts = j.candidates?.[0]?.content?.parts || [];
  const out = parts.map((p) => p.text || '').join('').trim();
  if (!out) throw new Error('empty answer from model');
  return parseModelJson(out);
}

async function askGemini(question, subject, sources, deadline) {
  const order = goodModel ? [goodModel, ...CANDIDATES.filter((m) => m !== goodModel)] : CANDIDATES.slice();
  let lastErr = null;
  for (const model of order) {
    const left = deadline - Date.now();
    if (left < 1500) break;
    try {
      const out = await callModel(model, question, subject, sources, left);
      goodModel = model;
      return { model, ...out };
    } catch (e) {
      lastErr = e;
      console.error(`model ${model} failed status=${e.status || '-'} ${e.message}`);
      if (e.status === 404) {
        const i = CANDIDATES.indexOf(model);
        if (i > -1) CANDIDATES.splice(i, 1);
        if (goodModel === model) goodModel = null;
      }
      if (e.status !== 503 && e.status !== 429 && e.status !== 404) throw e;
    }
  }
  throw lastErr || new Error('no model answered');
}

// Best effort only: a serverless instance has no shared memory across invocations.
const hits = new Map();
function allow(ip) {
  const now = Date.now();
  const rec = hits.get(ip) || { n: 0, t: now };
  if (now - rec.t > 60_000) {
    rec.n = 0;
    rec.t = now;
  }
  rec.n += 1;
  hits.set(ip, rec);
  return rec.n <= 20;
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body) {
    try {
      return JSON.parse(req.body);
    } catch {
      return null;
    }
  }
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 32_000) return null;
  }
  try {
    return JSON.parse(raw || '{}');
  } catch {
    return null;
  }
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('allow', 'POST');
    return json(res, 405, { error: 'method not allowed' });
  }
  if (!KEY) return json(res, 500, { error: 'missing_key', detail: 'GEMINI_API_KEY is not set' });

  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'x';
  if (!allow(ip)) return json(res, 429, { error: 'too many questions, wait a minute' });

  const data = await readBody(req);
  if (!data) return json(res, 400, { error: 'bad json' });

  const question = String(data.question || '').trim().slice(0, 1200);
  if (!question) return json(res, 400, { error: 'empty question' });
  const subject = String(data.subject || '').trim().slice(0, 120);
  let sources = Array.isArray(data.sources) ? data.sources.slice(0, 5) : [];

  // Notes from the control page: best effort, never blocking the answer.
  try {
    const mod = getNotesModule();
    if (mod) {
      const extra = await mod.notesFor(question, 6500, 6, subject);
      if (extra.length) sources = extra.concat(sources).slice(0, 8);
    }
  } catch (e) {
    console.error('notes lookup failed: ' + e.message);
  }

  const started = Date.now();
  try {
    const out = await askGemini(question, subject, sources, started + BUDGET_MS);
    console.log(`ask ok model=${out.model} ms=${Date.now() - started} q=${question.length}ch notes=${sources.length}`);
    return json(res, 200, { answer: out.answer, source: out.source, model: out.model });
  } catch (e) {
    const status = e.status === 400 || e.status === 401 || e.status === 403 ? 502 : 500;
    console.error(`ask failed status=${e.status || '-'} ms=${Date.now() - started} msg=${e.message}`);
    return json(res, status, { error: 'model_error', detail: e.message });
  }
};
