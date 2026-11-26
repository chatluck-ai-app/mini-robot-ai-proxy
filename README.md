# Mini Robot Buddy - AI chat proxy

Own service, separate from MAHDI AI. Keeps the AI provider key server-side; the APK never ships a key.

## Deploy (Render free tier)
- New Web Service, Runtime: Node (>=18). No build step. Start command: `npm start`.
- Env vars:
  - `GEMINI_API_KEY` (required) - the free Gemini key. Server-side only.
  - `AI_PROVIDER` (optional, default `gemini`)
  - `GEMINI_MODEL` (optional, default `gemini-2.0-flash`)
  - `RATE_LIMIT_PER_MIN` (optional, default 20 requests/min per client IP)
  - `DAILY_CAP` (optional, default 1500 requests/day across the whole service)

Abuse guards: per-IP sliding-window rate limit (client IP = rightmost X-Forwarded-For
entry only; leftmost entries are forgeable), global daily cap, and request-size limits
(max 20 messages, 8000 total chars, 64 KB body). Error codes: `rate_limit` (429),
`quota` (429), `too_large` (413), `config` (500), `connection` (502).
- `PORT` is set by Render automatically.

## Endpoints
- `GET /health` -> `{ok, provider, model, keyConfigured}`
- `POST /chat` body `{"messages":[{"role":"user","text":"..."}]}` -> `{"reply":"..."}`
  or `{ "error": "config|rate_limit|quota|connection", "message": "..." }`

System prompt: Egyptian Arabic Mini Robot Buddy companion, short warm replies.
