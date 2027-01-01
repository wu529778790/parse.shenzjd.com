# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

ParseShort is a short video parsing and download service built with **Next.js 15** (App Router, React 19). It parses video links from 22+ Chinese social media platforms (Douyin, Bilibili, Kuaishou, Weibo, Xiaohongshu, etc.) and Twitter/X. The frontend is a single-page app; the backend is a collection of API route handlers.

## Commands

```bash
npm run dev       # Dev server with Turbopack
npm run build     # Production build
npm start         # Start production server
npm run lint      # ESLint (next lint)
npm test          # Unit tests via Vitest (no network)
npm run test:watch # Vitest in watch mode
npm run test:live  # Live integration tests (requires RUN_LIVE_PARSE=1 + URLs in .env)
```

Run a single test file: `npx vitest run tests/share.test.ts`

## Architecture

### Backend: Middleware + Parser Modules in lib

Platform parsers live as pure async functions in `src/lib/parsers/{platform}.js` (default export, no HTTP boundary). Each platform API route (`src/app/api/{platform}/route.js`) is a thin wrapper around one:

```
import douyin from "@/lib/parsers/douyin";
export const GET = createApiHandler(douyin);
```

Platform routes are **externally blocked**. The closed-route list lives in `src/lib/blocked-platform-routes.ts` (dependency-free so the middleware bundle can import it) and is enforced at two layers: `src/middleware.ts` answers `/api/<closed-route>` with 403 before route resolution, and `createApiHandler()` (in `src/lib/api-middleware.ts`) answers 403 again as defense in depth; they exist as shells for possible future re-exposure. The unified entry `/api/parse` does NOT forward over HTTP: it resolves parsers via `getPlatformParser()` (`src/lib/platformRoutes.js`, lazy `import()` of the lib modules) and calls the function directly. Never reintroduce an internal-forwarding marker header — a client-forgeable header (`x-parse-internal`) once bypassed auth/quota/analytics.

`src/middleware.ts` is the first gate for everything under `/api/*` (`guardApi`): blacklisted source IPs get the honeypot (200 + promo JSON; plain 403 on the binary `image` / `video-proxy` proxies), closed platform routes get 403, unknown `/api/*` paths (scanner probes such as `/api/.env`) get a JSON 404 without rendering the page, and `parse` / `image` / `video-proxy` are rate-limited per source IP before any work is done. Its limits come from `API_RATE_LIMITS` in `src/lib/api-utils.js` (sliding windows: parse 10/10s + 30/min + 300/h, image 60/10s + 120/min, video-proxy 60/10s + 180/min, closed routes 15/10s + 30/min; env-overridable via `RATE_LIMIT_*`); IPv6 sources are keyed by /64 (`rateLimitKey`), rejected requests are not counted, and a 429 always carries `Retry-After`. Next bundles the middleware separately from route handlers, so module-level state is **not** shared between them — the limits inside the handlers are an independent second tier, not a duplicate of the middleware one: `createApiHandler()` keeps the legacy 60/min `rateLimit`, while the image and video-proxy handlers call `checkApiRateLimit` on their own instance. The client IP is the second-to-last `X-Forwarded-For` hop (`TRUSTED_PROXY_HOPS`, default 2) — never the first. EdgeOne appends the real client IP but leaves a client-supplied XFF in front of it, and OpenResty then appends the EdgeOne node, so the first hop is whatever the client sent (verified in production on 2026-12-26: a forged header passed straight through, and keying on the first hop let one random header per request escape both the limiter and the blacklist). A chain with fewer hops (local, tests, a direct hit on the origin) falls back to its last hop. The blacklist itself (`BLOCKED_IPS` / `BLOCKED_IPV6_PREFIXES` in `src/lib/api-utils.js`) is matched on that derived client; add IPv6 abusers as a /64 prefix, because privacy addresses rotate inside it.

`createApiHandler()` wraps the unified entry with: WeChat auth guard (wxauth-token cookie / Bearer → remote check via wx-auth, 10-min per-token cache), the handler-level rate limiting above, URL validation, SSRF protection, honeypot for blacklisted IPs, CORS, and error handling. Parsing is free and unlimited — there is no quota or billing gate (both the old free-quota/ad-unlock gate and the short-lived wx-auth points billing were removed); do not reintroduce one. The per-IP rate limits are abuse controls on request frequency, not per-user quotas. `/api/parse` passes `sharedCache` — a 24-hour result cache (`src/lib/result-cache.js`; Cloudflare Cache API on Workers, in-memory Map fallback on Node) storing the normalized result; on hit it probes the direct URL and re-parses when the cached link is definitively dead (404/410). Note the in-memory Map (max 5000, LRU) **is the production path** — the site runs on Docker/Node, where `caches` does not exist — and the probe is memoized 60s per direct URL with a 1.2s budget, because it is a synchronous outbound call on the cache-hit path (logs showed cache hits averaging 752ms / peaking at 5s, across only 56 distinct URLs for 232 hits). Bilibili direct links carry a signed `deadline`, so for those the staleness check reads the parameter (stale when less than 5 minutes remain) and sends no probe. Deterministic failures — HTTP 201 (link confirmed dead) and Douyin's "服务端过滤" — are additionally kept in a 5-minute negative cache (`src/lib/negative-cache.js`), so a user retrying the same link gets the same answer immediately instead of another 10–20s run through the fallback chain. All routes run on Node.js runtime.

Rejection and abuse logs must not be emitted per request: a single script hit a must-403 route 11,217 times in 29 minutes (88% of that day's log, enough to rotate the 10m×3 docker log ring in hours). Use `logThrottled(key, windowMs, buildMessage)` from `src/lib/api-utils.js`, which prints one line per key per window and folds the rest into a count.

Server-to-server calls to wx-auth (auth `check`/`userinfo`) go through `src/lib/wx-auth-endpoint.ts`, never `fetch` directly. Both containers live on the same host: the internal outlet (`WXAUTH_API_BASE=http://host.docker.internal:6702`, wx-auth's `6702` is bound to loopback + the docker0 gateway) is milliseconds, while the public domain round-trips through Cloudflare and intermittently hit the 5s timeout — which fail-closed the guard and rejected already-authenticated users with 401. The module resolves a comma-separated outlet list (`WX_AUTH_API_BASE` is accepted for parity with panhub), auto-appends the public outlet when only internal ones are configured, trips a 60s circuit breaker after 3 connection-level failures per outlet, and retries idempotent calls across outlets. Do not "simplify" it back to a single `fetch` on the public domain.

Analytics (`src/lib/analytics.js`) buffers parse events in memory and batch-flushes them to Turso (20 events or 30s, one pipeline request); `queryStats()` caches its full-table aggregation for 5 minutes — do not reintroduce per-request DB writes/reads.

Platform parsers are standalone async functions (not classes). They typically: follow short URL redirects → fetch HTML with spoofed User-Agents → extract video IDs → parse embedded JSON (`window._ROUTER_DATA`, `__APOLLO_STATE__`, etc.) → return structured JSON. Several keep module-level state for anonymous-cookie reuse (Douyin `ttwidCache`, Bilibili `anonCookieCache`, Weibo visitor cookie), persisted in the Turso `kv_store` table when configured. The Kuaishou core (`src/lib/kuaishouCore.js`) is a class with multi-strategy parsing.

User-Agent choice is load-bearing, not cosmetic — both platforms below break on desktop UA from a logged-out datacenter IP:
- **Xiaohongshu** (`src/lib/parsers/xhs.js`): the note page 302s to `/login?redirectPath=...` for desktop Chrome/Edge UA, but returns the full `__INITIAL_STATE__` for an iPhone Safari UA. Keep the mobile UA; optional `XHS_COOKIE` is only an extra. From an overseas egress the short link chain ends on `www.rednote.com` — the international alias of the same site, so page-host checks go through `isXhsPageHost` (xiaohongshu.com + rednote.com), never a literal domain match. Landing on `/404/sec_<token>` is the risk-control / expired-link page: answer 400 with "re-copy the link from the app", not a generic parse failure.
- **Douyin share text**: the command-code tail is sometimes glued to the short link (`v.douyin.com/<code>/7.66 复制打开抖音`); `normalizeDouyinShortLink` (`src/utils/share.ts`) cuts the URL back to `https://v.douyin.com/<code>/` before extraction and before fetching it.
- **Kuaishou** (`src/lib/kuaishouCore.js`): `www.kuaishou.com/short-video/<id>` answers a mobile UA with a 63-byte anti-bot JSON (`{"result":2,...}`). Always fetch the mobile share page `https://m.gifshow.com/fw/photo/<id>` (its data is escaped JSON — `unescapeEmbeddedJson`) and prefer `.mp4` over the HLS `.m3u8` it also contains. Bilibili bangumi (`/bangumi/play/ep|ss<id>`) cannot use `/x/player/playurl` (returns `-404`); it needs the PGC endpoints (`/pgc/view/web/season` + `/pgc/player/web/playurl`).

### Frontend: Single Page App

- `src/components/VideoParserForm.tsx` — Main form: auto-reads clipboard, extracts URLs with debounce, auto-detects platform, caches results in sessionStorage
- `src/components/videos/` — Platform-specific result display components, barrel-exported from `index.ts`
- `src/utils/share.ts` — URL extraction from Chinese social media share text, platform detection
- `src/config/video-platforms.ts` — Platform metadata (name, color, emoji) for UI
- `src/lib/platforms.js` — Platform registry with domain mapping (used server-side)

### Key Lib Files

- `src/lib/api-utils.js` — Cache, rate limits (`API_RATE_LIMITS` / `checkApiRateLimit`), IP blacklist, `logThrottled`, SSRF protection, response helpers
- `src/lib/blocked-platform-routes.ts` — Platform routes closed to the public (shared by middleware and `createApiHandler`)
- `src/lib/negative-cache.js` — Short-TTL cache for deterministic parse failures
- `src/lib/redirect-location.js` — Follow 3xx redirects for short URLs
- `src/lib/meipai-decode.js` — Meipai video base64 decode algorithm

## Environment Variables

Configure in `.env` for full functionality:

- `DOUYIN_COOKIE`, `DOUYIN_USER_AGENT` — Douyin parsing
- `WEIBO_COOKIE` — Weibo parsing
- `TURSO_DB_URL`, `TURSO_AUTH_TOKEN` — Turso (libsql) database for parse analytics; when unset, analytics is silently disabled
- `BILIBILI_RELAY_URL`, `BILIBILI_RELAY_TOKEN` — 国内中继（广州轻量云，直通协议），B站与快手共用；`KUAISHOU_RELAY_URL` / `KUAISHOU_RELAY_TOKEN` 可单独覆盖快手出口
- `YUANBAO_COOKIE` / `PINDUODUO_COOKIE` — Cookie-gated platforms (`finder` 视频号 / `pinduoduo`). Both are hard-gated by `src/lib/cookieRequiredPlatforms.ts`: without the env var, `/api/parse` rejects the platform with a clear "暂未开放" message before any parse work, the engines endpoint skips it, and the frontend hides it (`HIDDEN_PLATFORM_KEYS` in `src/config/video-platforms.ts` — remove the key there and rebuild to re-show). Setting the env re-enables parsing with no code change. Use throwaway accounts: parsing happens with the account's login identity from a datacenter IP, which is exactly the profile platform risk control flags.
- `DOUBAO_COOKIE` (optional) — 豆包 original-quality channel; without it the parser degrades to the public share API (watermarked preview), so doubao stays enabled cookie-free
- `ZHIHU_COOKIE` (optional) — 知乎 anti-risk-control login state; anonymous parsing works normally, cookie only helps on datacenter IPs (HTTP 403 / error 40362)
- `STATS_API_KEY` — Bearer key protecting `GET /api/stats`; when unset, the stats endpoint returns 403
- `RATE_LIMIT_PARSE_BURST` / `_PER_MIN` / `_PER_HOUR` (10 / 30 / 300), `RATE_LIMIT_IMAGE_BURST` / `_PER_MIN` (60 / 120), `RATE_LIMIT_VIDEO_BURST` / `_PER_MIN` (60 / 180), `RATE_LIMIT_BLOCKED_BURST` / `_PER_MIN` (15 / 30) — per-source-IP limits applied in the middleware; in-memory, per process
- `TRUSTED_PROXY_HOPS` (2) — how many proxies append a hop to `X-Forwarded-For` in front of the app (EdgeOne + OpenResty); decides which hop is the real client
- `VIDEO_PROXY_IDLE_TIMEOUT_MS` (30000) — how long the video proxy waits for the next upstream chunk before aborting
- `VIDEO_PROXY_MAX_BYTES` (104857600 = 100MB) — largest file the video proxy will relay; judged on the whole file size (Content-Length, or the Content-Range total on 206), so Range requests cannot bypass it, and unknown-length responses are cut at the limit. The owner's rule: parsing still returns the direct link, but the server does not carry big files for users (one user pulled 1.8GB through the origin in 40 minutes on 2027-01-01). The frontend probes it with a 1-byte Range request (`useVideoProxySizeGuard`) and shows the 413 message instead of a broken player

## Conventions

- **Mixed JS/TS**: Core lib files are plain JS (`src/lib/*.js`), API routes are JS, components are TSX, types in `src/types/`
- **Path alias**: `@/*` maps to `./src/*` (configured in tsconfig + vitest)
- **npm** is the package manager
- Test files use `@ts-nocheck` for flexibility
- API response format: `{ code: 200, msg: "...", data: {...}, platform: "..." }`

## Deployment

Three targets: Vercel (one-click), Cloudflare Workers (`wrangler.toml`), Docker (GHCR + Docker Hub via GitHub Actions). The Docker CI workflow runs unit tests before building.
