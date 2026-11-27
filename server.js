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

// Client IP derivation (same logic as MAHDI v5.4, verified live on Render):
//   client -> Cloudflare edge -> Render proxy -> Render internal (10.x) -> app
// Every hop APPENDS; a caller can only forge entries on the LEFT. Find the rightmost
// Cloudflare-range entry whose right side is only Cloudflare/private; the real client
// is the entry just left of it. Anything else shares ONE "unknown" bucket (fail-safe).
const net = require('net');
function parseIp(s) {
  const v = net.isIP(s);
  if (v === 4) return { v, n: s.split('.').reduce((a, o) => (a << 8n) | BigInt(o), 0n), bits: 32 };
  if (v === 6) {
    let h = s.toLowerCase(); if (h.includes('.')) return null;
    const [l, r = ''] = h.split('::');
    const L = l ? l.split(':') : [], R = r ? r.split(':') : [];
    const full = h.includes('::') ? [...L, ...Array(8 - L.length - R.length).fill('0'), ...R] : L;
    return { v, n: full.reduce((a, g) => (a << 16n) | BigInt(parseInt(g || '0', 16)), 0n), bits: 128 };
  }
  return null;
}
const CF = ['173.245.48.0/20','103.21.244.0/22','103.22.200.0/22','103.31.4.0/22','141.101.64.0/18','108.162.192.0/18','190.93.240.0/20','188.114.96.0/20','197.234.240.0/22','198.41.128.0/17','162.158.0.0/15','104.16.0.0/13','104.24.0.0/14','172.64.0.0/13','131.0.72.0/22','2400:cb00::/32','2606:4700::/32','2803:f800::/32','2405:b500::/32','2405:8100::/32','2a06:98c0::/29','2c0f:f248::/32']
  .map(c => { const [a, p] = c.split('/'); const ip = parseIp(a); return { v: ip.v, n: ip.n, bits: ip.bits, p: BigInt(p) }; });
function inNet(ip, c) { if (ip.v !== c.v) return false; const sh = BigInt(ip.bits) - c.p; return (ip.n >> sh) === (c.n >> sh); }
const isCf = ip => CF.some(c => inNet(ip, c));
function isInternal(ip) {
  if (ip.v === 4) { const o1 = Number(ip.n >> 24n), o2 = Number((ip.n >> 16n) & 255n);
    return o1 === 10 || o1 === 127 || (o1 === 172 && o2 >= 16 && o2 <= 31) || (o1 === 192 && o2 === 168) || (o1 === 169 && o2 === 254); }
  return ip.n === 1n || (ip.n >> 121n) === 0x7en || (ip.n >> 118n) === 0x3fan;
}
function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff !== 'string') return 'unknown';
  const parts = xff.split(',').map(x => x.trim()).filter(Boolean);
  const ents = [];
  for (const p of parts) { const ip = parseIp(p); if (!ip) return 'unknown'; ents.push({ s: p, ip }); }
  for (let i = ents.length - 2; i > 0; i--) {
    if (!isCf(ents[i].ip)) continue;
    if (ents.slice(i + 1).every(e => isCf(e.ip) || isInternal(e.ip))) {
      const derived = ents[i - 1].s;
      const cfh = (req.headers['cf-connecting-ip'] || '').trim();
      if (cfh && cfh !== derived) return 'unknown';
      return derived;
    }
    return 'unknown';
  }
  return 'unknown';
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
  if ((req.method === 'GET' || req.method === 'HEAD') && ['/health', '/healthz', '/'].includes((req.url || '').split('?')[0])) return json(res, 200, { ok: true });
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
