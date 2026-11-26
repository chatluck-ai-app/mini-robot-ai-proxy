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
    const msgs = Array.isArray(payload.messages) ? payload.messages.slice(-20) : null;
    if (!msgs || !msgs.length) return json(res, 400, { error: 'messages_required' });
    try {
      let reply;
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
