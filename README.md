# Krikbuzz Live — Real-Time Cricket Match Centre with AI

A mobile-first, real-time cricket match centre featuring sub-second WebSocket fan-out, gap-free reconnect replay, next-over predictions with a live leaderboard, rate-limited & AI-moderated fan chat, grounded AI commentary and Q&A, Redis pub/sub horizontal scaling, and bonus PWA offline scorecard, wicket push notifications, and voice "Ask the match".

## Features Implemented

### Mandatory (M1–M7)
- **M1 Auth & Roles**: Secure `scrypt` password hashing (per-user salt + timing-safe comparison), HMAC-SHA256 JWT bearer auth, `fan` and `admin` roles strictly enforced on the server (public signup always creates `fan`).
- **M2 Live Feed & Scorecard**: Every ball persisted in SQLite (`node:sqlite`, WAL mode) with a strictly increasing `seq`. Accurate scorecard counting legal balls only for overs/run rate, excluding wides from balls faced, excluding byes/leg-byes from bowler runs, and excluding run outs from bowler wickets.
- **M3 Realtime + Replay**: Native WebSocket hub (`/ws?matchId=<id>&since=<seq>`) serializes each broadcast once for fast fan-out to 50+ concurrent clients in milliseconds. Reconnecting clients receive every missed ball strictly in ascending `seq` order **before** live buffered events, with zero gaps or duplicates.
- **M4 Predictions & Leaderboard**: Predict `0-5`, `6-10`, or `11+` runs before an over starts. Locked on the first delivery of the over, one prediction per fan per over (DB `UNIQUE` constraint + HTTP 409), auto-scored on over completion (**10** exact, **3** adjacent, **0** miss), live leaderboard broadcast over WebSocket.
- **M5 Fan Chat**: Realtime WebSocket chat per match with a sliding-window rate limit (**5 messages / 10 seconds** → HTTP 429) and AI + guardrail moderation blocking abuse/hate/harassment/spam (**HTTP 422**).
- **M6 AI Commentary & Q&A**:
  - One-line AI commentary generated **asynchronously** from ball data only — never blocking the live feed.
  - "Ask the match" grounded strictly in stored match balls, with a post-generation numeric verification guardrail and explicit refusal for unanswerable questions (weather, salaries, future outcomes, unrelated trivia).
  - Supports **Gemini**, **Groq**, or **OpenRouter** via `.env` **and** works cleanly offline with zero API keys using a deterministic grounded engine.
- **M7 Product Quality**: Responsive mobile-first dark stadium UI, loading/empty/error states, ARIA live regions, skip link, keyboard focus styles, and admin simulator controls.

### Good to Have (G1–G2) & Bonus
- **G1 Redis Pub/Sub Scaling**: Built-in Redis pub/sub adapter (`REDIS_URL`) + `docker-compose.yml` running 2 API instances behind Redis.
- **G2 AI Innings Summary**: Automatically generates and broadcasts **3 highlights** when an innings finishes.
- **Bonus — Offline PWA Scorecard**: Service Worker (`sw.js`) + Web App Manifest + `localStorage` snapshot caching.
- **Bonus — Wicket Push Notifications**: Browser Notification API toggle + in-app toast & scoreboard flash on wickets and sixes.
- **Bonus — Voice "Ask the match"**: Web Speech API microphone input + optional Text-to-Speech read-aloud toggle.

---

## Quick Start (Windows / macOS / Linux)

**Prerequisite**: Node.js `>= 22.5.0` (uses built-in `node:sqlite` — no C++ build tools needed!).

```bash
cd krikbuzz-live
npm install
npm start
```

Open **http://localhost:3000** in your browser.
- The `demo` match starts live automatically and delivers a ball every **3 seconds**, looping forever with monotonically increasing `seq`.
- Default seeded admin account (for `POST /api/matches/demo/simulate` and Admin Sim buttons):
  - Email: `admin@krikbuzz.live`
  - Password: `Admin@123`

### Optional: Configure Real LLM (Gemini / Groq / OpenRouter)
Copy `.env.example` to `.env` and set one key:
```env
GEMINI_API_KEY=your-key-here
# or GROQ_API_KEY=your-key-here
# or OPENROUTER_API_KEY=your-key-here
```

### Optional: Scale WebSocket Hub Across 2 Instances (Redis Pub/Sub)
```bash
docker compose up --build
```
This starts Redis + `api-1` (`:3000`, simulator on) + `api-2` (`:3001`, simulator off). Connect a client to `:3000` and another to `:3001` — both receive every ball in sync!

---

## Running Tests

```bash
npm test            # Unit + full REST/WS contract tests
npm run test:load   # 50 simultaneous WS clients (<1s latency) + reconnect replay test
```

---

## Required API Contract

| Endpoint | Auth | Description |
| --- | --- | --- |
| `GET /api/health` | Public | `{ "status": "ok", ... }` |
| `POST /api/auth/signup` | Public | `{ email, password, name }` → `201 { token, user }` (always `fan`) |
| `POST /api/auth/login` | Public | `{ email, password }` → `200 { token, user }` |
| `GET /api/matches` | Public | List matches including `demo` |
| `GET /api/matches/:id/balls?since=<seq>` | Public | `{ balls: [...] }` strictly after `seq`, ordered ascending |
| `WS /ws?matchId=<id>&since=<seq>` | Public | Replays missed balls in order, then streams live `{ type: "ball", seq, ... }` |
| `POST /api/matches/:id/predictions` | Bearer | `{ innings, over, bucket }` (`0-5`, `6-10`, `11+`) |
| `GET /api/matches/:id/leaderboard` | Public | Ranked live prediction leaderboard |
| `POST /api/matches/:id/chat` | Bearer | `{ text }` (429 after 5/10s, 422 if abusive) |
| `POST /api/matches/:id/ask` | Public | `{ question }` → `{ answer, refused, source, grounded }` |
| `POST /api/matches/:id/simulate` | Admin | Triggers next delivery (optional `{ outcome }`) |

---

## Walkthrough Prep Notes

1. **How does a reconnecting fan get missed balls without duplicates or gaps?**
   On `/ws?matchId=<id>&since=<seq>`, `server/wsHub.js` registers the socket in the match room **before** querying SQLite (`replaying = true`). Any live balls published during the DB query are pushed into that socket's `liveBuffer`. The hub then sends every DB ball with `seq > since` ordered ascending, emits `replay_complete`, drains `liveBuffer` while skipping any `seq <= lastSeqSent` (deduplication), and only then switches `replaying = false`.
2. **How do you stop the AI from inventing stats?**
   Three layers in `server/ai.js`:
   - Pre-flight **refusal guardrails** reject unanswerable questions (weather, salaries, future outcomes, off-field trivia) before calling the LLM.
   - Strict grounding prompt injects **only** computed scorecard facts from stored balls.
   - Post-generation **numeric grounding verifier** (`verifyNumericGrounding`) extracts every number from the LLM response and checks it exists in the stored match facts; if any number is invented, the output is discarded and replaced with the deterministic data-backed answer.
3. **What breaks first at 100,000 fans?**
   - **Single Node.js process WebSocket fan-out & memory** (each socket uses ~50–100 KB; 100k sockets = 5–10 GB RAM + single-threaded event loop saturation during JSON broadcast bursts) → Fix with horizontal WS gateway pods + Redis pub/sub / NATS / Kafka fan-out.
   - **SQLite write lock / single-file bottleneck** → Move to PostgreSQL (with read replicas for `GET /balls?since=...` and Redis sorted-set hot cache for the last N balls so reconnect storms don't hammer the DB).
   - **Reconnect storm ("thundering herd")** when a cell tower drops → Client jittered exponential backoff + CDN/edge caching for `GET /balls?since=` + batched replay.
   - **In-memory rate limiter** → Move sliding window counter to Redis atomic Lua script / sorted sets so limits hold across all instances.
