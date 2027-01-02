'use strict';
// Daftar — the app's single serverless endpoint.
//
// The page posts here for everything; the Gemini key lives only in the Vercel
// environment (GEMINI_API_KEY) and is never sent to the browser.
//
// Contract: POST /api/ask {mode, question, subject, sources?}
//   mode 'ask'        {question, subject, sources?}      -> {answer, source, model}
//   mode 'example'    {question, subject}                -> {answer, source, model}
//   mode 'solve'      {question, subject}                -> {title, steps[], mistake, answer, source, model}
//   mode 'quiz'       {subject, count?, topic?}          -> {questions[], model}
//   mode 'ocr'        {image: dataURL}                   -> {text, model}
//   mode 'summarize'  {text, subject}                    -> {title, points[], terms[], tip, model}
//   mode 'suggest'    {subject}                          -> {suggestions[], model}
//
// Every request needs a Google session (the cookie /api/admin?action=auth sets).
// Each signed-in person gets a daily allowance, and the whole project has a
// second, wider cap so one busy hour cannot burn the free model quota.
//
// Notes uploaded through the control page (/api/admin) live in Vercel Blob.
// Every mode that answers from the material reads those notes through
// notesFor()/notesSpread() in admin.js, so answers stay grounded in the books
// the student uploaded instead of the model's memory.

const API = 'https://generativelanguage.googleapis.com/v1beta';
const KEY = (process.env.GEMINI_API_KEY || '').trim();

// Tried in order. A model that answers is remembered; 503/429 means "busy, try the
// next one"; 404 means "gone for this key", so it is dropped for the rest of the warm instance.
const CANDIDATES = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-flash-latest'];
let goodModel = null;

// Vercel's default function limit is short, so the whole request has a hard budget.
const BUDGET_MS = Number(process.env.ASK_BUDGET_MS || 12000);
const OCR_BUDGET_MS = Number(process.env.OCR_BUDGET_MS || 25000);

const MODES = ['ask', 'example', 'solve', 'quiz', 'ocr', 'summarize', 'suggest', 'chapters', 'chapter'];

// How much of the key one client can spend. Each entry is a sliding minute.
const LIMITS = {
  ask: { n: 20, ms: 60000 },
  example: { n: 12, ms: 60000 },
  solve: { n: 12, ms: 60000 },
  quiz: { n: 6, ms: 60000 },
  ocr: { n: 6, ms: 60000 },
  summarize: { n: 10, ms: 60000 },
  suggest: { n: 8, ms: 60000 },
  chapters: { n: 10, ms: 60000 },
  chapter: { n: 10, ms: 60000 },
};

// A second, much looser ceiling per network address. A class on one campus
// Wi-Fi must never feel this; it is only here so one machine cannot hammer the
// model key. The real per-minute limits above count the account, not the IP.
const NET_LIMITS = { ask: 400, example: 300, solve: 300, quiz: 120, ocr: 120, summarize: 200, suggest: 160, chapters: 200, chapter: 200 };

// Daily allowances. Per person, then a project-wide safety cap.
const USER_DAY_LIMIT = Number(process.env.ASK_USER_DAY_LIMIT || 40);
const GLOBAL_DAY_LIMIT = Number(process.env.ASK_GLOBAL_DAY_LIMIT || 1200);
const USAGE_PATH = 'usage/daftar-usage.json';
// When the project allowance runs out, it comes back with Google's own daily
// reset, which is midnight Pacific = 10:00 in Cairo.
const RESET_LABEL = '١٠ الصبح';

// A second provider for the moments Gemini answers 429: OpenRouter's free
// models. The key is only ever read from the environment and never logged.
const OR_URL = 'https://openrouter.ai/api/v1/chat/completions';
const OR_KEY = (process.env.OPENROUTER_API_KEY || '').trim();
const OR_TEXT_MODELS = (process.env.OPENROUTER_MODELS ||
  'meta-llama/llama-3.3-70b-instruct:free,qwen/qwen-2.5-72b-instruct:free,google/gemma-2-9b-it:free')
  .split(',').map((m) => m.trim()).filter(Boolean);
const OR_VISION_MODELS = (process.env.OPENROUTER_VISION_MODELS ||
  'qwen/qwen2.5-vl-72b-instruct:free,meta-llama/llama-3.2-11b-vision-instruct:free')
  .split(',').map((m) => m.trim()).filter(Boolean);

const MAX_IMAGE_CHARS = 4000000; // ~3 MB of image, as a base64 data URL
const MAX_TEXT_CHARS = 14000;
const MAX_BODY_CHARS = 6000000;

// The control page module also owns the notes lookup and the vision call. It is
// required lazily so a problem there can never stop the chat from answering.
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

// ---------------------------------------------------------------- daily allowance

// Cairo's calendar day, so "tomorrow" means tomorrow for the student.
function dayKey() {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
  } catch (e) {
    return new Date().toISOString().slice(0, 10);
  }
}

function arNum(n) {
  return String(n).replace(/[0-9]/g, (d) => '٠١٢٣٤٥٦٧٨٩'[+d]);
}

// One document in the same store as the notes, so every serverless instance
// sees the same counters. A failed read or write never blocks an answer.
async function bumpUsage(mod, sub) {
  if (!mod || typeof mod.blobReadText !== 'function' || typeof mod.blobWriteText !== 'function') return null;
  try {
    if (typeof mod.blobAuth === 'function' && !mod.blobAuth()) return null;
  } catch (e) {
    return null;
  }
  const day = dayKey();
  let doc = null;
  try {
    const raw = await mod.blobReadText(USAGE_PATH, 200000);
    if (raw) doc = JSON.parse(raw);
  } catch (e) {
    doc = null;
  }
  if (!doc || typeof doc !== 'object' || doc.day !== day) doc = { day, users: {}, total: 0 };
  if (!doc.users || typeof doc.users !== 'object') doc.users = {};
  const used = Number(doc.users[sub] || 0);
  const total = Number(doc.total || 0);
  const out = {
    day,
    userUsed: used,
    userLimit: USER_DAY_LIMIT,
    total,
    globalLimit: GLOBAL_DAY_LIMIT,
    userLeft: USER_DAY_LIMIT - used - 1,
    globalLeft: GLOBAL_DAY_LIMIT - total - 1,
  };
  // Only count the call if it is allowed to happen.
  if (out.userLeft < 0 || out.globalLeft < 0) return out;
  doc.users[sub] = used + 1;
  doc.total = total + 1;
  try {
    await mod.blobWriteText(USAGE_PATH, JSON.stringify(doc));
  } catch (e) {
    console.error('usage write failed: ' + e.message);
  }
  return out;
}

// ---------------------------------------------------------------- prompts

const STYLE =
  'أنت مساعد دراسي لطلبة كلية التجارة، جامعة قنا. اللغة: عربي مصري بسيط وواضح. الطالب في سنة أولى. اشرح بجمل قصيرة.';

const GROUND = [
  'قواعد صارمة:',
  '1) ما تنسبش إجابتك لمذكرة محاضرة أو لكتاب أو لصفحة إلا لو النص ده مرفق فعلاً مع السؤال في المقتطفات. لو مفيش مقتطفات، قول إن ده شرح عام.',
  '2) ما تخترعش أرقام أو أسماء مراجع أو صفحات.',
  '3) لو المقتطفات مفيهاش الإجابة، قول كده صريح واشرح من العام.',
].join('\n');

function systemPrompt(subject) {
  return [
    STYLE,
    subject ? `المادة الحالية: ${subject}.` : '',
    GROUND,
    '4) لو السؤال مش واضح، اسأل سؤال توضيحي قصير بدل ما تخمن.',
    '5) لو السؤال خارج مواد التجارة، قول إن ده خارج نطاقك.',
    '6) لو استخدمت نص من المقتطفات، حط اسم المصدر في حقل "source" زي ما هو مكتوب.',
    'ردّك في صيغة JSON بالشكل ده بالظبط: {"answer": "نص الإجابة", "source": "اسم المصدر أو null"}',
  ]
    .filter(Boolean)
    .join('\n');
}

function examplePrompt(subject) {
  return [
    STYLE,
    subject ? `المادة الحالية: ${subject}.` : '',
    'المطلوب: تشرح المفهوم اللي الطالب هيسأل عليه بمثال واحد محدد من الحياة اليومية في مصر (سوق، مواصلات، أكل، موبايل، إيجار، مكسب).',
    'امشي كده: المثال الأول في سطرين، وبعد كده اربطه بالتعريف اللي في المقتطفات، وفي الآخر سطر واحد يقول ليه المثال ده بيوضح المفهوم.',
    GROUND,
    'ردّك في صيغة JSON بالشكل ده بالظبط: {"answer": "نص الشرح", "source": "اسم المصدر أو null"}',
  ]
    .filter(Boolean)
    .join('\n');
}

function solvePrompt(subject) {
  return [
    STYLE,
    subject ? `المادة الحالية: ${subject}.` : '',
    'إنت بتحل مسألة مع الطالب خطوة بخطوة، زي مدرس خصوصي.',
    'قواعد:',
    '1) من ٣ لـ ٦ خطوات. كل خطوة: عنوان قصير في "title"، شرح سطرين بالكتير في "detail"، والقانون أو الحساب في "formula".',
    '2) لو الطالب كتب حله أو قال إنه طلع رقم غلط، راجع خطواته وحدد الغلطة في "mistake": رقم الخطوة، وإيه اللي عمله، وإيه الصح. لو مفيش حل منه، خلي "mistake" = null.',
    '3) احسب بنفسك وراجع النتيجة قبل ما تكتبها. ما تخترعش أرقام.',
    '4) لو المقتطفات فيها القانون أو طريقة الحل، استخدمها وحط اسم المذكرة في "source".',
    '5) "answer" = النتيجة النهائية في سطر واحد (رقم + وحدة + معنى).',
    '6) لو المسألة ناقصة بيانات، قول في "mistake" إن فيه بيانات ناقصة وإيه هي، وكمّل بالفرض الواضح.',
    'ردّك في صيغة JSON بالشكل ده بالظبط:',
    '{"title":"عنوان قصير للمسألة","steps":[{"title":"...","detail":"...","formula":"..."}],"mistake":null,"answer":"...","source":null}',
  ]
    .filter(Boolean)
    .join('\n');
}

function quizPrompt(subject, count) {
  return [
    STYLE,
    subject ? `المادة الحالية: ${subject}.` : '',
    `هتعمل امتحان من المقتطفات المرفقة: ${count} أسئلة، والأنواع متنوعة.`,
    'قواعد:',
    '1) وزّع الأنواع كده: حوالي نصهم اختيار من متعدد، وربعهم صح أو خطأ، وربعهم مسألة محلولة.',
    '2) كل سؤال إجابته موجودة في المقتطفات. ما تخترعش معلومة ولا رقم مش موجود في المقتطف.',
    '3) "source" = عنوان المذكرة اللي السؤال منها، زي ما هو مكتوب في المقتطف.',
    '4) "why" = سطرين بالكتير: ليه الإجابة الصح صح، وإيه الغلطة اللي الطالب بيعملها غالباً.',
    '5) وزّع الأسئلة على المقتطفات، مش كلها من نفس الجزء.',
    '6) لو المقتطفات مش كفاية للعدد، قلل العدد بدل ما تخترع.',
    'الشكل بالظبط:',
    '{"questions":[',
    ' {"type":"mcq","q":"...","options":["أ","ب","ج","د"],"answer":0,"why":"...","source":"..."},',
    ' {"type":"tf","q":"...","answer":true,"why":"...","source":"..."},',
    ' {"type":"solve","q":"نص المسألة","steps":[{"title":"...","detail":"...","formula":"..."}],"answer":"النتيجة النهائية","why":"...","source":"..."}',
    ']}',
    'في mcq حقل "answer" رقم الاختيار الصح من 0 لـ 3، وفي tf يكون true أو false.',
  ]
    .filter(Boolean)
    .join('\n');
}

function summarizePrompt(subject) {
  return [
    STYLE,
    subject ? `المادة الحالية: ${subject}.` : '',
    'هتلخّص صفحة من كشكول الطالب أو محاضرة.',
    'قواعد:',
    '1) اعتمد على النص المرفق بس. ما تضيفش معلومات من عندك.',
    '2) "title" = عنوان قصير للمحاضرة من النص نفسه.',
    '3) "points" = من ٥ لـ ٨ نقاط قصيرة، كل نقطة فكرة واحدة، بلغة الطالب.',
    '4) "terms" = التعريفات أو القوانين المهمة اللي لازم يحفظها، ٥ بالكتير، كل واحد {"term":"...","def":"..."}.',
    '5) "tip" = نصيحة مذاكرة واحدة عملية للمحاضرة دي.',
    '6) لو النص ناقص أو مش مفهوم، قول كده في "tip" وما تخترعش.',
    'ردّك في صيغة JSON بالشكل ده بالظبط:',
    '{"title":"...","points":["..."],"terms":[{"term":"...","def":"..."}],"tip":"..."}',
  ]
    .filter(Boolean)
    .join('\n');
}

function suggestPrompt(subject) {
  return [
    STYLE,
    subject ? `المادة الحالية: ${subject}.` : '',
    'هتقترح على الطالب ٣ أسئلة قصيرة يسألها في الشات عن المادة دي.',
    'قواعد:',
    '1) كل الأسئلة من المقتطفات المرفقة، وفي المادة دي بس.',
    '2) كل سؤال قصير، ٨ كلمات بالكتير، وبلغة الطالب اليومية.',
    '3) نوّع بينهم: واحد تعريف، واحد تطبيق أو مثال، واحد "إيه الفرق" أو "ليه".',
    '4) ما تخترعش موضوع مش موجود في المقتطفات.',
    'ردّك في صيغة JSON بالشكل ده بالظبط: {"suggestions":["سؤال","سؤال","سؤال"]}',
  ]
    .filter(Boolean)
    .join('\n');
}

function notesBlock(sources) {
  if (!Array.isArray(sources) || !sources.length) return '';
  return sources.map((s, i) => `[${i + 1}] ${s.title || 'مصدر'}\n${s.text || ''}`).join('\n\n');
}

// ---------------------------------------------------------------- model calls

function parseModelJson(text) {
  const t = String(text || '').trim();
  const cleaned = t.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    const j = JSON.parse(cleaned);
    if (j && typeof j === 'object') return j;
  } catch {
    /* not JSON */
  }
  // Some answers arrive with a sentence before the object: take the outer braces.
  const a = cleaned.indexOf('{');
  const b = cleaned.lastIndexOf('}');
  if (a > -1 && b > a) {
    try {
      const j = JSON.parse(cleaned.slice(a, b + 1));
      if (j && typeof j === 'object') return j;
    } catch {
      /* give up */
    }
  }
  return null;
}

function json(res, code, obj) {
  res.statusCode = code;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(obj));
}

async function callModel(model, parts, opts, ms) {
  const gen = {
    temperature: opts.temperature == null ? 0.4 : opts.temperature,
    maxOutputTokens: opts.maxTokens || 1200,
  };
  if (opts.json !== false) gen.responseMimeType = 'application/json';
  const body = { contents: [{ role: 'user', parts }], generationConfig: gen };
  if (opts.system) body.systemInstruction = { parts: [{ text: opts.system }] };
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
  const out = (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim();
  if (!out) throw new Error('empty answer from model');
  return out;
}

// Same request, second provider. Only called when Gemini says "out of quota".
function orParts(parts, system) {
  const content = [];
  for (const p of parts) {
    if (p && typeof p.text === 'string') content.push({ type: 'text', text: p.text });
    else if (p && p.inlineData) {
      content.push({
        type: 'image_url',
        image_url: { url: `data:${p.inlineData.mimeType};base64,${p.inlineData.data}` },
      });
    }
  }
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content });
  return messages;
}

async function runOpenRouter(parts, opts, deadline) {
  if (!OR_KEY) return null;
  const vision = parts.some((p) => p && p.inlineData);
  const models = vision ? OR_VISION_MODELS : OR_TEXT_MODELS;
  if (!models.length) return null;
  const body = {
    messages: orParts(parts, opts.system),
    temperature: opts.temperature == null ? 0.4 : opts.temperature,
    max_tokens: opts.maxTokens || 1200,
  };
  if (opts.json !== false) body.response_format = { type: 'json_object' };
  let lastErr = null;
  for (const model of models) {
    const left = deadline - Date.now();
    if (left < 2000) break;
    try {
      const r = await fetch(OR_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${OR_KEY}`,
          'HTTP-Referer': 'https://daftar-rho-sand.vercel.app',
          'X-Title': 'Daftar',
        },
        body: JSON.stringify(Object.assign({ model }, body)),
        signal: AbortSignal.timeout(Math.max(2000, left)),
      });
      const text = await r.text();
      if (!r.ok) {
        const err = new Error('openrouter HTTP ' + r.status);
        err.status = r.status;
        throw err;
      }
      const j = JSON.parse(text);
      const out = String(j?.choices?.[0]?.message?.content || '').trim();
      if (!out) throw new Error('openrouter empty');
      console.log(`fallback ok provider=openrouter model=${model}`);
      return { model: 'openrouter:' + model, text: out };
    } catch (e) {
      lastErr = e;
      console.error('openrouter failed status=' + (e.status || '-') + ' ' + e.message);
    }
  }
  throw lastErr || new Error('openrouter unavailable');
}

// Walks the candidate list; returns {model, text}.
async function runModel(parts, opts, deadline) {
  const order = goodModel ? [goodModel, ...CANDIDATES.filter((m) => m !== goodModel)] : CANDIDATES.slice();
  let lastErr = null;
  let quota = false;
  for (const model of order) {
    const left = deadline - Date.now();
    if (left < 1500) break;
    try {
      const text = await callModel(model, parts, opts, left);
      goodModel = model;
      return { model, text };
    } catch (e) {
      lastErr = e;
      console.error(`model ${model} failed status=${e.status || '-'} ${e.message}`);
      if (e.status === 404) {
        const i = CANDIDATES.indexOf(model);
        if (i > -1) CANDIDATES.splice(i, 1);
        if (goodModel === model) goodModel = null;
      }
      if (e.status === 429 || e.status === 503 || /quota|rate limit/i.test(String(e.message))) quota = true;
      if (e.status !== 503 && e.status !== 429 && e.status !== 404) throw e;
    }
  }
  if (quota || !lastErr) {
    const alt = await runOpenRouter(parts, opts, deadline).catch((e) => {
      console.error('fallback failed: ' + e.message);
      return null;
    });
    if (alt) return alt;
  }
  throw lastErr || new Error('no model answered');
}

// ---------------------------------------------------------------- rate limits
// Best effort only: a serverless instance has no shared memory across invocations.

const hits = new Map();
function allow(ip, key, limit, windowMs) {
  const id = key + ':' + ip;
  const now = Date.now();
  const rec = hits.get(id) || { n: 0, t: now };
  if (now - rec.t > windowMs) {
    rec.n = 0;
    rec.t = now;
  }
  rec.n += 1;
  if (hits.size > 4000) hits.clear();
  hits.set(id, rec);
  return rec.n <= limit;
}


// ---------------------------------------------------------------- body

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
    if (raw.length > MAX_BODY_CHARS) return null;
  }
  try {
    return JSON.parse(raw || '{}');
  } catch {
    return null;
  }
}

function str(v, max) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function list(v) {
  return Array.isArray(v) ? v : [];
}

// Options are shuffled server side so the right answer is not always first.
// Three shapes come back from the model: multiple choice, true/false, and a
// worked problem. Anything that does not fit one of them is dropped, so a
// malformed question never reaches the screen.
function normalizeQuestion(q) {
  if (!q || typeof q !== 'object') return null;
  const text = str(q.q, 500);
  if (!text) return null;
  const source = str(q.source, 120) || null;
  const why = str(q.why, 600);
  const type = str(q.type, 12).toLowerCase();
  const options = list(q.options).map((o) => str(o, 300)).filter(Boolean);

  if (type === 'tf' || (!options.length && (q.answer === true || q.answer === false))) {
    const a = q.answer === true || String(q.answer).toLowerCase() === 'true' || q.answer === 1;
    return { type: 'tf', q: text, answer: a, why, source };
  }

  if (type === 'solve' || !options.length) {
    const steps = cleanSteps(q.steps);
    const answer = str(typeof q.answer === 'string' ? q.answer : q.answer_text, 600);
    if (!answer && !steps.length) return null;
    return { type: 'solve', q: text, steps, answer, why, source };
  }

  if (options.length < 4) return null;
  const correct = Number(q.answer);
  if (!Number.isInteger(correct) || correct < 0 || correct > 3) return null;
  const order = options.slice(0, 4).map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = order[i];
    order[i] = order[j];
    order[j] = t;
  }
  return {
    type: 'mcq',
    q: text,
    options: order.map((i) => options[i]),
    answer: order.indexOf(correct),
    why,
    source,
  };
}

function cleanSteps(v) {
  return list(v)
    .map((s) => ({
      title: str(s && s.title, 160),
      detail: str(s && s.detail, 600),
      formula: str(s && s.formula, 300),
    }))
    .filter((s) => s.title || s.detail || s.formula)
    .slice(0, 7);
}

// ---------------------------------------------------------------- notes

// Chunks for a whole-subject activity (a quiz): spread across the material
// rather than clustered on one keyword.
async function chunksForQuiz(mod, subject, topic) {
  if (mod && typeof mod.notesSpread === 'function') {
    const spread = await mod.notesSpread(subject, 5600, 6);
    if (spread && spread.length) return spread;
  }
  if (mod && typeof mod.notesFor === 'function') {
    const seed = topic || subject || 'مقدمة';
    const hit = await mod.notesFor(seed, 5600, 6, subject);
    if (hit && hit.length) return hit;
    const anywhere = await mod.notesFor(seed, 5600, 6, '');
    if (anywhere && anywhere.length) return anywhere;
  }
  return [];
}

async function chunksForQuestion(mod, question, subject) {
  if (!mod || typeof mod.notesFor !== 'function') return [];
  try {
    return (await mod.notesFor(question, 6500, 6, subject)) || [];
  } catch (e) {
    console.error('notes lookup failed: ' + e.message);
    return [];
  }
}

// ---------------------------------------------------------------- chapters
// A chapter list is only ever built from the material itself. First the headings
// the note already has; if there are none, the model may point at the chapters
// it can actually see, and every one it names has to be found in the text by a
// quote before it is accepted. Nothing is invented.

const HEAD_WORDS = ['الفصل', 'الباب', 'الوحدة', 'المحاضرة', 'الدرس', 'الجزء'];
// The ordinal after the heading word, including the feminine forms a scanned
// book uses ("الوحدة الأولى"), and the printed digits.
const ORDINAL_RE = new RegExp(
  '^(?:الحادي عشر|الثاني عشر|الأول|الثاني|الثالث|الرابع|الخامس|السادس|السابع|الثامن|التاسع|العاشر' +
    '|الأولى|الثانية|الثالثة|الرابعة|الخامسة|السادسة|السابعة|الثامنة|التاسعة|العاشرة|[0-9٠-٩]{1,3})(?![\\u0621-\\u064A])'
);
const SEP_RE = /^[ \t]*[:：\-–—][ \t]*/;
// Words that mean the line kept going into the sentence instead of naming a
// chapter. A heading is a name, not a clause.
const HEAD_STOP = ['ولكن', 'وإذا', 'إذا', 'أي', 'حيث', 'بينما', 'وذلك', 'علمت', 'ذلك', 'هذه', 'هذا',
  'وهو', 'وهي', 'قد', 'كان', 'كانت', 'يكون', 'تكون', 'يبدأ', 'تبدأ', 'ثم', 'بل', 'لكن', 'عندما',
  'وهذا', 'وهذه', 'ويمكن', 'يمكن', 'نحو', 'كذلك'];

// A heading line, or null. The line may start with the page marker and a
// printed number; after the heading word it needs an ordinal or a colon/dash,
// and the name it carries has to stay short and free of sentence words.
function headingOnLine(line) {
  const raw = String(line || '');
  let lead = raw.length - raw.replace(/^[ \t]+/, '').length;
  let rest = raw.slice(lead);
  const mark = rest.match(/^===\s*صفحة\s*[0-9٠-٩]+\s*===\s*/);
  if (mark) { lead += mark[0].length; rest = rest.slice(mark[0].length); }
  const num = rest.match(/^[0-9٠-٩]{1,3}\s*[.)\-ـ]\s*/);
  if (num) { lead += num[0].length; rest = rest.slice(num[0].length); }
  const word = HEAD_WORDS.find((w) => rest.indexOf(w) === 0);
  if (!word) return null;
  let after = rest.slice(word.length).replace(/^[ \t]+/, '');
  let sep = '';
  const ord = after.match(ORDINAL_RE);
  if (ord) {
    sep = ord[0];
    after = after.slice(ord[0].length);
    const colon = after.match(/^[ \t]*[:：][ \t]*/);
    if (colon) { sep += ':'; after = after.slice(colon[0].length); }
  } else {
    const dash = after.match(SEP_RE);
    if (!dash) return null;                  // "الوحدة من السلعة..." is prose
    sep = dash[0].trim();
    after = after.slice(dash[0].length);
  }
  const tail = String(after).split(/[.،؛؟!]/)[0].replace(/\s+/g, ' ').trim();
  if (tail.length > 60) return null;         // a sentence that ran on
  const words = tail ? tail.split(' ') : [];
  if (words.some((w) => HEAD_STOP.indexOf(w) > -1)) return null;
  const title = (word + (sep ? ' ' + sep : '') + (tail ? ' ' + tail : '')).replace(/\s+/g, ' ').trim();
  if (title.length > 90) return null;
  return { title, offset: lead };
}

const PAGE_RE = /===\s*صفحة\s*([0-9٠-٩]+)\s*===/g;

function normAr(t) {
  return String(t || '')
    .replace(/[ًٌٍَُِّْـ]/g, '')
    .replace(/[إأآا]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/\s+/g, ' ')
    .trim();
}

// Chapters the note already names. Each one runs to the next heading.
function headingHits(text) {
  const src = String(text || '');
  const hits = [];
  const lines = src.split('\n');
  let at = 0;
  for (let i = 0; i < lines.length; i++) {
    const h = headingOnLine(lines[i]);
    if (h && h.title.length >= 4) {
      hits.push({ title: h.title.slice(0, 90), start: at + h.offset });
      if (hits.length > 60) break;
    }
    at += lines[i].length + 1;
  }
  return hits;
}

// detail, when given, collects the headings that were found but folded into the
// chapter above them because their own text was too short to stand alone.
function chaptersFromHeadings(text, detail) {
  const src = String(text || '');
  const hits = headingHits(src);
  if (hits.length < 2) return [];
  // A table of contents repeats every title at the top of the note. The body
  // heading comes later, so the last occurrence of a title is the real one.
  const byTitle = new Map();
  hits.forEach((h) => { byTitle.set(normAr(h.title).slice(0, 40), h); });
  const uniq = Array.from(byTitle.values()).sort((a, b) => a.start - b.start);
  if (uniq.length < 2) return [];
  const out = [];
  for (let i = 0; i < uniq.length; i++) {
    const start = uniq[i].start;
    const end = i + 1 < uniq.length ? uniq[i + 1].start : src.length;
    const chars = end - start;
    if (chars < 150) {                      // a stray line, not a chapter
      if (detail && detail.dropped) detail.dropped.push({ title: uniq[i].title, chars });
      continue;
    }
    out.push({ title: uniq[i].title, start, end, chars });
  }
  return out;
}

// No headings at all: the book's own page numbers, grouped into readable blocks.
function blocksFromPages(text) {
  const src = String(text || '');
  const marks = [];
  PAGE_RE.lastIndex = 0;
  let m;
  while ((m = PAGE_RE.exec(src))) marks.push({ page: m[1], at: m.index });
  if (marks.length < 3) return [];
  const target = 22000;
  const out = [];
  let i = 0;
  while (i < marks.length) {
    const start = marks[i].at;
    let j = i;
    while (j + 1 < marks.length && marks[j + 1].at - start < target) j++;
    const end = j + 1 < marks.length ? marks[j + 1].at : src.length;
    if (end - start >= 500) {
      out.push({
        title: j > i ? `صفحات ${marks[i].page}–${marks[j].page}` : `صفحة ${marks[i].page}`,
        start, end, chars: end - start,
      });
    }
    i = j + 1;
  }
  return out;
}

// The model names chapters it can see, quoting the first words of each. A quote
// that cannot be found in the note means that chapter is dropped, not invented.
function quoteStart(src, quote) {
  const words = String(quote || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean).slice(0, 5);
  if (words.length < 3) return -1;
  const pattern = words
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[\\s\\u064B-\\u0652\\u0640\\u200c-\\u200f]*[\\s\\S]{0,40}?');
  try {
    const re = new RegExp(pattern);
    const m = re.exec(src);
    return m ? m.index : -1;
  } catch (e) {
    return -1;
  }
}

function chaptersFromQuotes(text, items) {
  const src = String(text || '');
  const found = [];
  (items || []).forEach((it) => {
    const title = String((it && it.title) || '').replace(/\s+/g, ' ').trim().slice(0, 90);
    const quote = String((it && (it.quote || it.anchor)) || '');
    if (!title || quote.length < 12) return;
    const at = quoteStart(src, quote);
    if (at < 0) return;                       // not in the note: not a chapter
    found.push({ title, at });
  });
  if (found.length < 2) return [];
  found.sort((a, b) => a.at - b.at);
  const out = [];
  for (let i = 0; i < found.length; i++) {
    const start = found[i].at;
    const end = i + 1 < found.length ? found[i + 1].at : src.length;
    if (end - start < 150) continue;
    out.push({ title: found[i].title, start, end, chars: end - start });
  }
  return out;
}

// The deterministic part of the derivation, shared with the admin report: the
// note's own headings first, then its own page numbers. No model, no guessing.
// The app only offers a chapter picker when there is more than one chapter, so
// a single block stays "no chapters" here exactly as it always did.
function deriveChapters(text) {
  const scan = chapterScan(text);
  if (scan.chapters.length < 2) return { from: 'none', chapters: [] };
  return { from: scan.from, chapters: scan.chapters };
}

// The same derivation, plus the bookkeeping needed to answer "how much of this
// note do the chapters actually account for": text before the first chapter,
// any gap between chapters, text after the last one, and headings that were
// found but folded away. Nothing here invents a chapter.
function chapterScan(text) {
  const src = String(text || '');
  const detail = { dropped: [] };
  let from = 'none';
  let chapters = chaptersFromHeadings(src, detail);
  if (chapters.length >= 2) from = 'headings';
  else {
    chapters = blocksFromPages(src);
    from = chapters.length ? 'pages' : 'none';
  }
  const gaps = [];
  let at = 0;
  chapters.forEach((c) => {
    if (c.start > at) gaps.push({ at, chars: c.start - at });
    at = c.end;
  });
  if (at < src.length) gaps.push({ at, chars: src.length - at });
  gaps.forEach((g) => {
    g.text = String(src.slice(g.at, g.at + 160)).replace(/\s+/g, ' ').trim();
  });
  const coveredChars = chapters.reduce((a, c) => a + c.chars, 0);
  return {
    from,
    chapters,
    dropped: detail.dropped,
    headChars: chapters.length ? chapters[0].start : src.length,
    tailChars: chapters.length ? Math.max(0, src.length - chapters[chapters.length - 1].end) : 0,
    gaps,
    coveredChars,
    totalChars: src.length,
  };
}

function chapterPrompt(subject) {
  return [
    STYLE,
    `المادة: ${subject || 'المادة'}.`,
    'المطلوب: تلخيص فصل واحد من مذكرة المادة، من النص المرفق فقط.',
    'قواعد صارمة:',
    '1) كل كلمة في التلخيص والقوانين والتريكات لازم تكون موجودة في النص المرفق. ممنوع تجيب حاجة من بره.',
    '2) لو حاجة مش موجودة في النص، ما تخترعهاش، وحطها في "missing" كجملة قصيرة تقول إيه الناقص.',
    '3) التريكات = اللي بيتسأل في الامتحان والغلطات الشائعة، بس لو النص بيقولها أو بيلزم منها لزوم واضح.',
    '4) القوانين: اكتب المعادلة زي ما هي في النص، وجنبها استخدامها في سطر.',
    'ردّك في صيغة JSON بالشكل ده بالظبط:',
    '{"title":"اسم الفصل","summary":["نقطة","نقطة"],"laws":[{"name":"اسم القانون","formula":"المعادلة","use":"بيتستخدم في إيه"}],"tricks":["تريكة"],"missing":["النص مش بيقول ..."]}',
  ].join('\n');
}

function chapterListPrompt(subject) {
  return [
    STYLE,
    `المادة: ${subject || 'المادة'}.`,
    'هات فهرس المذكرة: الفصول اللي موجودة فعلاً في النص المرفق، بترتيبها.',
    'لكل فصل اكتب اسمه زي ما هو في النص، واقتبس أول ١٠ كلمات من بدايته بالحرف في "quote".',
    'ممنوع تخترع فصل مش موجود. لو النص مش مقسوم فصول، رجّع {"chapters":[]}.',
    'ردّك في صيغة JSON: {"chapters":[{"title":"...","quote":"..."}]}',
  ].join('\n');
}

// ---------------------------------------------------------------- handler

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('allow', 'POST');
    return json(res, 405, { error: 'method not allowed' });
  }
  if (!KEY) return json(res, 500, { error: 'missing_key', detail: 'GEMINI_API_KEY is not set' });

  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'x';

  const data = await readBody(req);
  if (!data) return json(res, 400, { error: 'bad json' });

  const mode = str(data.mode, 20).toLowerCase() || 'ask';
  if (MODES.indexOf(mode) < 0) return json(res, 400, { error: 'unknown_mode' });

  // Who is asking comes first, so the throttle counts the person and not the
  // network they happen to share with the rest of their class.
  const mod = getNotesModule();
  if (!mod || typeof mod.userSubFromRequest !== 'function') {
    return json(res, 503, { error: 'auth_unavailable', detail: 'السيرفر لسه بيجهّز. جرّب تاني بعد شوية.' });
  }
  const sub = mod.userSubFromRequest(req);
  if (!sub) {
    return json(res, 401, { error: 'unauthorized', detail: 'لازم تسجّل دخول بحساب جوجل الأول.' });
  }

  const lim = LIMITS[mode] || LIMITS.ask;
  if (!allow(sub, mode, lim.n, lim.ms)) {
    return json(res, 429, {
      error: 'too_many',
      detail: 'استنى دقيقة وجرّب تاني. ده تنظيم للسرعة عشان كل الناس تلاقي دورها، مش مشكلة في حسابك.',
    });
  }
  if (!allow('net:' + ip, mode, NET_LIMITS[mode] || 400, lim.ms)) {
    return json(res, 429, {
      error: 'too_many_net',
      detail: 'النت اللي انت عليه مستخدم التطبيق بشكل كبير دلوقتي. جرّب بعد دقيقة.',
    });
  }

  // Daily allowance, per person and for the project as a whole. The chapter list
  // is derived and cached, and a cached chapter summary costs nothing, so those
  // two are billed only when they actually call the model.
  const metered = mode !== 'chapters' && mode !== 'chapter';
  const usage = metered ? await bumpUsage(mod, sub) : null;
  if (usage && usage.userLeft < 0) {
    return json(res, 429, {
      error: 'user_daily',
      detail: `وصلت لحد النهاردة: ${arNum(usage.userLimit)} سؤال. الحصة بترجع بكرة الصبح، ومذاكرتك كلها محفوظة.`,
    });
  }
  if (usage && usage.globalLeft < 0) {
    return json(res, 429, {
      error: 'global_daily',
      detail: `خلاص استهلكنا حصة النهاردة. الأسئلة بترجع ${RESET_LABEL}، استعمل الوقت ده في مراجعة المذكرات.`,
    });
  }

  const subject = str(data.subject, 120);
  const started = Date.now();

  try {
    if (mode === 'ask' || mode === 'example') {
      const question = str(data.question, 1200);
      if (!question) return json(res, 400, { error: 'empty question' });

      let sources = list(data.sources).slice(0, 5);
      const extra = await chunksForQuestion(mod, question, subject);
      if (extra.length) sources = extra.concat(sources).slice(0, 8);

      const block = notesBlock(sources);
      const prompt = block
        ? `المقتطفات من مذكرات المادة:\n${block}\n\nسؤال الطالب: ${question}`
        : `سؤال الطالب: ${question}`;

      const out = await runModel(
        [{ text: prompt }],
        {
          system: mode === 'example' ? examplePrompt(subject) : systemPrompt(subject),
          temperature: mode === 'example' ? 0.7 : 0.4,
          maxTokens: 1400,
        },
        started + BUDGET_MS
      );
      const j = parseModelJson(out.text) || {};
      const answer = typeof j.answer === 'string' && j.answer.trim() ? j.answer.trim() : out.text;
      const source = typeof j.source === 'string' && j.source.trim() ? j.source.trim() : null;
      console.log(`${mode} ok model=${out.model} ms=${Date.now() - started} notes=${sources.length}`);
      // No material for this subject: the answer is general knowledge, and the
      // student is told so instead of being left to think it came from his notes.
      return json(res, 200, {
        ok: true, mode, answer, source, model: out.model,
        noNotes: sources.length === 0,
        note: sources.length === 0
          ? 'المادة دي مفيهاش مذكرات مرفوعة لسه، فالإجابة دي من المعلومات العامة مش من مذكراتك.'
          : null,
      });
    }

    if (mode === 'solve') {
      const question = str(data.question, 1500);
      if (!question) return json(res, 400, { error: 'empty question' });

      const sources = await chunksForQuestion(mod, question, subject);
      const block = notesBlock(sources);
      const prompt = [
        block ? `المقتطفات من مذكرات المادة:\n${block}` : 'مفيش مقتطفات متاحة للمادة دي.',
        `المسألة:\n${question}`,
        'حل المسألة بالخطوات المطلوبة.',
      ].join('\n\n');

      const out = await runModel(
        [{ text: prompt }],
        { system: solvePrompt(subject), temperature: 0.2, maxTokens: 1800 },
        started + BUDGET_MS
      );
      const j = parseModelJson(out.text) || {};
      const steps = cleanSteps(j.steps);
      if (!steps.length) return json(res, 502, { error: 'no_steps', detail: 'الموديل مرجّعش خطوات مفهومة. جرّب تاني.' });
      console.log(`solve ok model=${out.model} ms=${Date.now() - started} steps=${steps.length}`);
      return json(res, 200, {
        ok: true,
        mode,
        title: str(j.title, 160) || 'حل المسألة',
        steps,
        mistake: str(j.mistake, 600) || null,
        answer: str(j.answer, 600),
        source: str(j.source, 120) || null,
        model: out.model,
        noNotes: sources.length === 0,
        note: sources.length === 0
          ? 'المادة دي مفيهاش مذكرات مرفوعة لسه، فالحل ده من المعلومات العامة مش من مذكراتك.'
          : null,
      });
    }

    if (mode === 'quiz') {
      const count = Math.min(12, Math.max(4, Number(data.count) || 10));
      const topic = str(data.topic, 200);
      const chunks = await chunksForQuiz(mod, subject, topic);
      if (!chunks.length) {
        return json(res, 200, { ok: true, mode, questions: [], empty: 'no_notes', subject });
      }
      const block = notesBlock(chunks);
      const prompt = `المقتطفات من مذكرات ${subject || 'المادة'}:\n${block}\n\nاعمل ${count} أسئلة.`;
      const out = await runModel(
        [{ text: prompt }],
        { system: quizPrompt(subject, count), temperature: 0.6, maxTokens: 300 + count * 320 },
        started + BUDGET_MS
      );
      let j = parseModelJson(out.text) || {};
      // Tolerate a wrapper: {"answer":"{...questions...}"}
      if (!Array.isArray(j.questions) && typeof j.answer === 'string') {
        const inner = parseModelJson(j.answer);
        if (inner && Array.isArray(inner.questions)) j = inner;
      }
      const questions = list(j.questions)
        .map(normalizeQuestion)
        .filter((q) => q && q.q)
        .slice(0, count);
      console.log(`quiz ok model=${out.model} ms=${Date.now() - started} q=${questions.length} chunks=${chunks.length}`);
      if (!questions.length) {
        return json(res, 200, { ok: true, mode, questions: [], empty: 'no_questions', subject });
      }
      // Fewer questions than asked for means the material ran out: say so
      // rather than pretend the exam is complete.
      return json(res, 200, {
        ok: true,
        mode,
        subject,
        questions,
        asked: count,
        thin: questions.length < count,
        model: out.model,
      });
    }

    // ---------------------------------------------------------- chapter list
    if (mode === 'chapters') {
      if (typeof mod.notesFull !== 'function') {
        return json(res, 503, { ok: false, error: 'notes_unavailable', detail: 'السيرفر لسه بيجهّز. جرّب تاني بعد شوية.' });
      }
      const full = await mod.notesFull(subject);
      const notes = (full && full.notes) || [];
      if (!notes.length) {
        return json(res, 200, { ok: true, mode, subject, chapters: [], empty: 'no_notes' });
      }
      const version = full.version || 'v1';
      const slug = normAr(subject || 'all').replace(/[^a-z0-9\u0600-\u06FF]+/gi, '-').slice(0, 40) || 'all';
      const cachePath = `cache/daftar-chapters-${slug}-${version}.json`;

      let cached = null;
      try {
        const raw = await mod.blobReadText(cachePath, 8000);
        if (raw) cached = JSON.parse(raw);
      } catch (e) { cached = null; }
      if (cached && Array.isArray(cached.chapters) && cached.chapters.length) {
        return json(res, 200, { ok: true, mode, subject, version, from: cached.from, chapters: cached.chapters, cached: true, notes: notes.length });
      }

      // The whole subject as one text, so a chapter slice is a plain substring.
      let text = '';
      notes.forEach((n) => {
        text += `\n\n=== مذكرة: ${n.title} ===\n\n` + String(n.text || '');
      });

      const derived = deriveChapters(text);
      let chapters = derived.chapters;
      let from = derived.from;
      if (chapters.length < 2) {
        // Ask the model only to point at chapters it can see, then keep the ones
        // whose quote is really in the text.
        const u = await bumpUsage(mod, sub);
        if (u && u.userLeft < 0) {
          return json(res, 429, { error: 'user_daily', detail: `وصلت لحد النهاردة: ${arNum(u.userLimit)} سؤال. الحصة بترجع بكرة الصبح، ومذاكرتك كلها محفوظة.` });
        }
        const sample = text.slice(0, 30000);
        try {
          const out = await runModel(
            [{ text: `النص:\n${sample}` }],
            { system: chapterListPrompt(subject), temperature: 0.1, maxTokens: 900 },
            started + BUDGET_MS
          );
          const j = parseModelJson(out.text) || {};
          chapters = chaptersFromQuotes(text, list(j.chapters));
          if (chapters.length >= 2) from = 'model';
        } catch (e) {
          console.error('chapter list failed: ' + e.message);
        }
      }
      if (chapters.length < 2) {
        chapters = blocksFromPages(text);
        if (chapters.length >= 2) from = 'pages';
      }
      if (chapters.length < 2) {
        // Honest dead end: the note is one block of text with no chapters in it.
        return json(res, 200, {
          ok: true, mode, subject, version, chapters: [], from: 'none',
          reason: 'no_structure',
          detail: 'المذكرة دي مش مقسومة فصول، فمفيش فصول أختار منها. تقدر تلخّص صورة من الكشكول.',
          notes: notes.length,
        });
      }
      const clean = chapters.map((c, i) => ({
        id: 'c' + (i + 1),
        title: c.title,
        chars: c.chars,
        pages: Math.max(1, Math.round(c.chars / 1800)),
      }));
      try {
        await mod.blobWriteText(cachePath, JSON.stringify({ v: 1, from, at: new Date().toISOString(), chapters: clean }));
      } catch (e) { console.error('chapter cache write failed: ' + e.message); }
      console.log(`chapters ok from=${from} n=${clean.length} subject=${subject}`);
      return json(res, 200, { ok: true, mode, subject, version, from, chapters: clean, cached: false, notes: notes.length });
    }

    // ---------------------------------------------------------- one chapter
    if (mode === 'chapter') {
      if (typeof mod.notesFull !== 'function') {
        return json(res, 503, { ok: false, error: 'notes_unavailable', detail: 'السيرفر لسه بيجهّز. جرّب تاني بعد شوية.' });
      }
      const id = str(data.id, 12);
      if (!id) return json(res, 400, { error: 'bad_chapter' });
      const wantRefresh = data.refresh === true;
      const full = await mod.notesFull(subject);
      const notes = (full && full.notes) || [];
      if (!notes.length) return json(res, 200, { ok: true, mode, chapters: [], empty: 'no_notes' });
      const version = full.version || 'v1';
      const slug = normAr(subject || 'all').replace(/[^a-z0-9\u0600-\u06FF]+/gi, '-').slice(0, 40) || 'all';

      let listDoc = null;
      try {
        const raw = await mod.blobReadText(`cache/daftar-chapters-${slug}-${version}.json`, 8000);
        if (raw) listDoc = JSON.parse(raw);
      } catch (e) { listDoc = null; }

      let text = '';
      notes.forEach((n) => {
        text += `\n\n=== مذكرة: ${n.title} ===\n\n` + String(n.text || '');
      });
      const derived2 = deriveChapters(text);
      const ranges = derived2.chapters;
      const from = derived2.from;

      const idx = Number(String(id).replace(/[^0-9]/g, '')) - 1;
      const range = ranges[idx];
      if (!range) return json(res, 404, { error: 'no_chapter', detail: 'الفصل ده مش موجود في المذكرة.' });

      const cachePath = `cache/daftar-chapter-${slug}-${version}-${id}.json`;
      if (!wantRefresh) {
        try {
          const raw = await mod.blobReadText(cachePath, 8000);
          if (raw) {
            const hit = JSON.parse(raw);
            if (hit && hit.chapter) {
              return json(res, 200, Object.assign({ ok: true, mode, cached: true, from }, hit));
            }
          }
        } catch (e) { /* fall through to a fresh summary */ }
      }

      const u = await bumpUsage(mod, sub);
      if (u && u.userLeft < 0) {
        return json(res, 429, { error: 'user_daily', detail: `وصلت لحد النهاردة: ${arNum(u.userLimit)} سؤال. الحصة بترجع بكرة الصبح، ومذاكرتك كلها محفوظة.` });
      }
      if (u && u.globalLeft < 0) {
        return json(res, 429, { error: 'global_daily', detail: `خلاص استهلكنا حصة النهاردة. الأسئلة بترجع ${RESET_LABEL}، استعمل الوقت ده في مراجعة المذكرات.` });
      }

      const slice = text.slice(range.start, Math.min(range.end, range.start + 22000));
      const thin = slice.length < 1200;
      const out = await runModel(
        [{ text: `النص (فصل واحد من مذكرة ${subject || 'المادة'}):\n${slice}` }],
        { system: chapterPrompt(subject), temperature: 0.2, maxTokens: 1900 },
        started + BUDGET_MS
      );
      const j = parseModelJson(out.text) || {};
      const chapter = {
        id,
        title: str(j.title, 90) || range.title,
        summary: list(j.summary).map((x) => str(x, 400)).filter(Boolean).slice(0, 10),
        laws: list(j.laws)
          .map((x) => ({ name: str(x && x.name, 80), formula: str(x && x.formula, 160), use: str(x && x.use, 200) }))
          .filter((x) => x.name || x.formula)
          .slice(0, 12),
        tricks: list(j.tricks).map((x) => str(x, 400)).filter(Boolean).slice(0, 8),
        missing: list(j.missing).map((x) => str(x, 200)).filter(Boolean).slice(0, 6),
        chars: range.chars,
        thin,
        from,
      };
      console.log(`chapter ok id=${id} from=${from} chars=${slice.length} ms=${Date.now() - started}`);
      try {
        await mod.blobWriteText(cachePath, JSON.stringify({ chapter, from, at: new Date().toISOString() }));
      } catch (e) { console.error('chapter cache write failed: ' + e.message); }
      return json(res, 200, { ok: true, mode, cached: false, from, chapter });
    }

    if (mode === 'ocr') {
      const raw = typeof data.image === 'string' ? data.image : '';
      if (!raw) return json(res, 400, { error: 'bad_image' });
      if (raw.length > MAX_IMAGE_CHARS) return json(res, 413, { error: 'image_too_big' });
      const image = raw.trim();
      if (!mod || typeof mod.ocrImage !== 'function') {
        return json(res, 503, { error: 'ocr_unavailable', detail: 'ارفع ملف api/admin.js المحدّث الأول.' });
      }
      const text = await mod.ocrImage(image, started + OCR_BUDGET_MS);
      const clean = str(text, 20000);
      if (!clean) return json(res, 502, { error: 'ocr_empty', detail: 'مفيش نص واضح في الصورة.' });
      console.log(`ocr ok ms=${Date.now() - started} chars=${clean.length}`);
      return json(res, 200, { ok: true, mode, text: clean });
    }

    if (mode === 'suggest') {
      const chunks = await chunksForQuiz(mod, subject, '');
      if (!chunks.length) return json(res, 200, { ok: true, mode, suggestions: [], empty: 'no_notes' });
      const out = await runModel(
        [{ text: `المقتطفات من مذكرات ${subject || 'المادة'}:\n${notesBlock(chunks)}\n\nاقترح ٣ أسئلة.` }],
        { system: suggestPrompt(subject), temperature: 0.7, maxTokens: 500 },
        started + BUDGET_MS
      );
      let j = parseModelJson(out.text) || {};
      if (!Array.isArray(j.suggestions) && typeof j.answer === 'string') {
        const inner = parseModelJson(j.answer);
        if (inner && Array.isArray(inner.suggestions)) j = inner;
      }
      const suggestions = list(j.suggestions).map((x) => str(x, 120)).filter(Boolean).slice(0, 3);
      console.log(`suggest ok model=${out.model} ms=${Date.now() - started} n=${suggestions.length}`);
      return json(res, 200, { ok: true, mode, suggestions, model: out.model });
    }

    // summarize
    const text = str(data.text, MAX_TEXT_CHARS);
    if (text.length < 40) return json(res, 400, { error: 'text_too_short' });
    const out = await runModel(
      [{ text: `النص اللي اتقرأ من الصورة:\n\n${text}` }],
      { system: summarizePrompt(subject), temperature: 0.3, maxTokens: 1500 },
      started + BUDGET_MS
    );
    const j = parseModelJson(out.text) || {};
    const points = list(j.points).map((p) => str(p, 400)).filter(Boolean).slice(0, 10);
    if (!points.length) return json(res, 502, { error: 'no_summary', detail: 'التلخيص مرجعش نقاط. جرّب تاني.' });
    console.log(`summarize ok model=${out.model} ms=${Date.now() - started} points=${points.length}`);
    return json(res, 200, {
      ok: true,
      mode,
      title: str(j.title, 160),
      points,
      terms: list(j.terms)
        .map((t) => ({ term: str(t && t.term, 120), def: str(t && t.def, 400) }))
        .filter((t) => t.term && t.def)
        .slice(0, 6),
      tip: str(j.tip, 400),
      model: out.model,
    });
  } catch (e) {
    const quota = e.status === 429 || /quota|rate limit|exhausted/i.test(String(e.message));
    const status = quota ? 429 : e.status === 400 || e.status === 401 || e.status === 403 ? 502 : 500;
    console.error(`${mode} failed status=${e.status || '-'} ms=${Date.now() - started} msg=${e.message}`);
    if (quota) {
      return json(res, 429, {
        error: 'model_quota',
        detail: `الموديل مشغول أو حصته خلصت دلوقتي. جرّب تاني بعد دقيقة، ولو فضل كده يبقى الحصة بترجع ${RESET_LABEL}.`,
      });
    }
    // The technical text goes to the log, never to the student: it is English,
    // it names models and status codes, and it helps nobody on a phone.
    const friendly =
      e.name === 'TimeoutError' || /timeout|aborted/i.test(String(e.message))
        ? 'خد وقت أطول من المسموح. جرّب تاني، ولو حصل تاني جرّب سؤال أقصر.'
        : 'حصلت مشكلة. جرّب تاني.';
    return json(res, status, { error: 'model_error', detail: friendly });
  }
};

module.exports.deriveChapters = deriveChapters;
module.exports.chapterScan = chapterScan;
module.exports._internal = { deriveChapters, chapterScan, headingHits, headingOnLine, parseModelJson, normalizeQuestion, cleanSteps, quizPrompt, solvePrompt, summarizePrompt, suggestPrompt, examplePrompt, systemPrompt, chaptersFromHeadings, chaptersFromQuotes, blocksFromPages, quoteStart, normAr };
