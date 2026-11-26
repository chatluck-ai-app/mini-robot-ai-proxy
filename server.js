// Mini Robot Buddy - AI chat proxy (own service, separate from MAHDI AI).
// Keeps the provider API key server-side; the APK never ships a key.
// Env:
//   AI_PROVIDER   = gemini (default; only provider implemented now, abstraction below)
//   GEMINI_API_KEY= <key>   (server env var, NEVER in the APK)
//   GEMINI_MODEL  = gemini-2.0-flash (default; changeable without redeploying the app)
//   PORT          = 3000 (Render sets this automatically)
'use strict';
const http = require('http');

const PROVIDER = (process.env.AI_PROVIDER || 'gemini').toLowerCase();
// Abuse guards (free-quota protection). In-memory: fine for the single free-tier instance.
const PER_IP_PER_MIN = parseInt(process.env.RATE_LIMIT_PER_MIN || '20', 10);
const DAILY_CAP = parseInt(process.env.DAILY_CAP || '1500', 10);
const MAX_MESSAGES = 20;
const MAX_TOTAL_CHARS = 8000;
const ipHits = new Map();   // ip -> [timestamps]
let dayStamp = new Date().toISOString().slice(0, 10);
let dayCount = 0;

// Only trust the RIGHTMOST X-Forwarded-For entry (appended by Render's edge);
// leftmost entries can be forged by the caller. Never trust XFF wholesale.
function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    const parts = xff.split(',').map(x => x.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function rateLimited(ip) {
  const now = Date.now();
  const arr = (ipHits.get(ip) || []).filter(t => now - t < 60000);
  if (arr.length >= PER_IP_PER_MIN) { ipHits.set(ip, arr); return true; }
  arr.push(now); ipHits.set(ip, arr);
  if (ipHits.size > 5000) ipHits.clear();
  return false;
}

function dailyCapped() {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== dayStamp) { dayStamp = today; dayCount = 0; }
  return dayCount >= DAILY_CAP;
}
const MODEL = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
const KEY = process.env.GEMINI_API_KEY || '';

const SYSTEM_PROMPT = [
  'You are Mini Robot Buddy, a small friendly robot companion.',
  'Reply in Egyptian Arabic unless the user writes in another language.',
  'Keep replies short (1-3 sentences), warm and playful. No markdown.',
].join(' ');

function json(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(b);
}

async function geminiChat(messages) {
  if (!KEY) { const e = new Error('server has no GEMINI_API_KEY'); e.kind = 'config'; throw e; }
  const contents = messages.map(m => ({
    role: m.role === 'user' ? 'user' : 'model',
    parts: [{ text: String(m.text || '').slice(0, 4000) }],
  }));
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/'
    + encodeURIComponent(MODEL) + ':generateContent?key=' + encodeURIComponent(KEY);
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents,
      generationConfig: { temperature: 0.8, maxOutputTokens: 300 },
    }),
  });
  if (r.status === 429) { const e = new Error('provider rate limit'); e.kind = 'rate_limit'; throw e; }
  if (r.status === 400 || r.status === 403) { const e = new Error('provider rejected request (' + r.status + ')'); e.kind = 'config'; throw e; }
  if (!r.ok) { const e = new Error('provider error ' + r.status); e.kind = 'connection'; throw e; }
  const data = await r.json();
  const txt = (((data.candidates || [])[0] || {}).content || {}).parts;
  if (!txt || !txt[0] || !txt[0].text) { const e = new Error('empty provider reply'); e.kind = 'connection'; throw e; }
  return txt[0].text.trim();
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') return json(res, 200, { ok: true, provider: PROVIDER, model: MODEL, keyConfigured: !!KEY });
  if (req.method !== 'POST' || req.url !== '/chat') return json(res, 404, { error: 'not_found' });
  let body = '';
  req.on('data', c => { body += c; if (body.length > 65536) req.destroy(); });
  req.on('end', async () => {
    let payload;
    try { payload = JSON.parse(body || '{}'); } catch { return json(res, 400, { error: 'bad_json' }); }
    const ip = clientIp(req);
    if (rateLimited(ip)) return json(res, 429, { error: 'rate_limit', message: 'too many requests from this client, slow down' });
    if (dailyCapped()) return json(res, 429, { error: 'quota', message: 'service daily message cap reached, resets at midnight UTC' });
    const msgs = Array.isArray(payload.messages) ? payload.messages.slice(-MAX_MESSAGES) : null;
    if (!msgs || !msgs.length) return json(res, 400, { error: 'messages_required' });
    const totalChars = msgs.reduce((n, m) => n + String(m && m.text || '').length, 0);
    if (totalChars > MAX_TOTAL_CHARS) return json(res, 413, { error: 'too_large', message: 'conversation text too long' });
    try {
      let reply;
      dayCount++;
      if (PROVIDER === 'gemini') reply = await geminiChat(msgs);
      else return json(res, 500, { error: 'config', message: 'unknown AI_PROVIDER' });
      json(res, 200, { reply });
    } catch (e) {
      const kind = e.kind || 'connection';
      json(res, kind === 'config' ? 500 : 502, { error: kind, message: e.message });
    }
  });
});
server.listen(process.env.PORT || 3000, () => console.log('mini-robot-ai-proxy listening, provider=' + PROVIDER + ' model=' + MODEL));
