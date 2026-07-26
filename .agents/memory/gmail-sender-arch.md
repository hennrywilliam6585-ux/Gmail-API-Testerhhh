---
name: Gmail Sender architecture
description: Key decisions for the Gmail API Tester app — auth, storage, queue engine, frontend shape
---

## Auth
- JWT, signed with SESSION_SECRET env var (falls back to "fallback-dev-secret" in dev)
- Single seeded default account is created on api-server startup in `routes/auth.ts`
- No admin panel; no user creation UI
- 15-second in-memory auth cache in `middlewares/auth.ts` to reduce DB round-trips
- Token getter injected in `main.tsx` via `setAuthTokenGetter(() => localStorage.getItem("app_token"))`

## OAuth
- Backend detects Desktop ("installed") vs Web credentials and rejects Desktop with a clear message
- `getOAuthRedirectUri()` derives redirect URI from `REPLIT_DEV_DOMAIN` env var — no localhost
- `startAuth` returns `{ url, redirectUri }`; frontend stores redirectUri in `localStorage["oauth_redirect_uri"]`
- `oauth-callback.tsx` reads redirectUri from localStorage and sends it with the code exchange request
- Google Cloud Console must have the exact redirectUri registered under "Authorized redirect URIs"

## Storage
- OAuth credentials + tokens stored in `/tmp/gmail-sender/{userId}/{workspaceId}/` on disk
- Frontend always sends `workspaceId = "default"` (single workspace, no tabs)
- Backend still keys by `userId + workspaceId` for future extensibility

## Queue engine (artifacts/api-server/src/routes/gmail.ts)
- In-memory `Map<string, Campaign>` — campaigns do not survive server restarts
- 1–5 concurrent workers (default 1), configurable delay between sends (default 400ms)
- Exponential backoff on quota errors (HTTP 429): 30s → 60s → 120s → … max 3600s
- Rate-limit hit → pauses all workers via shared `pausePromise / pauseResolve`
- Permanent errors (400/403/404) fail immediately; transient errors retry ≤5 times
- SSE stream per campaign: `GET /api/gmail/campaign/:id/stream?token=<jwt>`
  - Supports ?token= query param because EventSource cannot set Authorization header
- Pause / Resume / Stop control endpoints

## Frontend (artifacts/gmail-tester)
- Single-page app with wouter router: /login → /  → /callback
- Auth state in `context/auth-context.tsx` — JWT decoded client-side, polled every 30s
- Home page has: credentials upload, OAuth flow, compose form, campaign settings, queue stats panel, log panel
- No workspace tabs; all per-workspace calls use `WORKSPACE_ID = "default"`

**Why:**
User spec explicitly excluded workspace tabs and admin panel to keep the UI focused.
