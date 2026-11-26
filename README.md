# Mini Robot Buddy - AI chat proxy

Own service, separate from MAHDI AI. Keeps the AI provider key server-side; the APK never ships a key.

## Deploy (Render free tier)
- New Web Service, Runtime: Node (>=18). No build step. Start command: `npm start`.
- Env vars:
  - `GEMINI_API_KEY` (required) - the free Gemini key. Server-side only.
  - `AI_PROVIDER` (optional, default `gemini`)
  - `GEMINI_MODEL` (optional, default `gemini-2.0-flash`)
- `PORT` is set by Render automatically.

## Endpoints
- `GET /health` -> `{ok, provider, model, keyConfigured}`
- `POST /chat` body `{"messages":[{"role":"user","text":"..."}]}` -> `{"reply":"..."}`
  or `{ "error": "config|rate_limit|quota|connection", "message": "..." }`

System prompt: Egyptian Arabic Mini Robot Buddy companion, short warm replies.
