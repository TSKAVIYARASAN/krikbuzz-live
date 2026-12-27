# Krikbuzz Live — Architecture

This document describes how Krikbuzz Live is structured, how real-time delivery and reconnect replay work, how the AI features stay grounded in stored data, and what needs to change to scale from 50 fans to 100,000 fans.

---

## 1. High-Level System Overview

```mermaid
flowchart LR
  subgraph Client["Mobile-First PWA Client (public/)"]
    UI["Scoreboard / Feed / Predict / Chat / Ask AI"]
    SW["Service Worker + localStorage Cache"]
    WSClient["WebSocket Client (auto-reconnect + since=seq)"]
  end

  subgraph Server["Node.js 22 Server (server/)"]
    API["Express REST API (app.js)"]
    WSHub["WebSocket Hub (wsHub.js)"]
    Auth["JWT + scrypt Auth (auth.js)"]
    Pred["Predictions & Scoring (predictions.js)"]
    Chat["Rate Limit + Moderation (chat.js)"]
    Sim["Ball Simulator (simulator.js)"]
    Cricket["Scorecard Engine (cricket.js)"]
    AI["AI Service (ai.js)"]
    Bus["Pub/Sub Bus (pubsub.js)"]
  end

  subgraph Data["Storage & Optional External Services"]
    DB["SQLite WAL DB (db.js / node:sqlite)"]
    Redis["Optional Redis Pub/Sub (REDIS_URL)"]
    LLM["Optional LLM (Gemini / Groq / OpenRouter)"]
  end

  UI -->|HTTPS REST| API
  WSClient <-->|WSS /ws?matchId=demo&since=seq| WSHub
  UI -.->|Offline snapshot| SW

  API --> Auth
  API --> Pred
  API --> Chat
  API --> AI
  API --> Cricket
  API --> DB
  API --> Bus

  Sim --> DB
  Sim --> Cricket
  Sim --> Pred
  Sim -->|Immediate live ball| Bus
  Sim -.->|Async non-blocking| AI

  Bus <-->|Single-instance or multi-instance| Redis
  Bus --> WSHub
  AI -.->|Optional API call| LLM
  Chat -.->|Optional secondary check| LLM
```

---

## 2. Module Breakdown

| File | Responsibility |
| --- | --- |
| `server/index.js` | Boots DB, seeds admin user, initializes services, attaches HTTP + WS hub, starts the `demo` simulator, and handles graceful shutdown. |
| `server/config.js` | Loads `.env` (zero dependencies) and exposes typed configuration defaults. |
| `server/db.js` | Manages SQLite (`node:sqlite`, WAL mode, foreign keys, prepared statements) for users, matches, sequenced balls, predictions, chat, and innings summaries. |
| `server/auth.js` | Hashes passwords with `crypto.scryptSync` + per-user random salt, verifies with `timingSafeEqual`, signs/verifies HMAC-SHA256 JWTs, enforces `fan` and `admin` roles on the server. |
| `server/cricket.js` | Pure domain calculator: formats overs from legal balls only, computes run rate, strike rate, economy, extras, partnerships, fall of wickets, chase equation, prediction lock window, and match fact summaries. |
| `server/simulator.js` | Drives the always-live `demo` match (default every 3 s), loops editions forever while keeping ball `seq` strictly increasing, triggers prediction scoring on over completion, and fires async AI commentary & innings summaries. |
| `server/predictions.js` | Validates `{ innings, over, bucket }`, blocks locked/duplicate predictions, scores completed overs inside a DB transaction (`10` exact / `3` adjacent / `0` miss), and queries the leaderboard. |
| `server/chat.js` | Sliding-window rate limiter (`5` messages / `10 s` per user) plus fast deterministic abuse/leetspeak/spam moderation with optional LLM check. |
| `server/ai.js` | Generates 1-line ball commentary, grounded Q&A (`Ask the match`), moderation checks, and 3-highlight innings summaries. Supports Gemini, Groq, OpenRouter, or offline deterministic mode. |
| `server/pubsub.js` | Event bus abstraction: synchronous in-memory `EventEmitter` by default, or Redis Pub/Sub (`krikbuzz:events`) when `REDIS_URL` is configured. |
| `server/wsHub.js` | Manages `/ws` rooms per `matchId`, single-serialize broadcast fan-out, ping/pong heartbeat, and gap-free replay-before-live catch-up. |
| `server/app.js` | Express REST API implementing the required contract, CORS, error formatting, and static PWA serving. |
| `public/*` | Mobile-first dark UI (`index.html`, `styles.css`, `app.js`), PWA manifest (`manifest.webmanifest`), offline Service Worker (`sw.js`), and icon (`icons/icon.svg`). |

---

## 3. Data Model (SQLite WAL)

```mermaid
erDiagram
  USERS ||--o{ PREDICTIONS : submits
  USERS ||--o{ CHAT_MESSAGES : sends
  MATCHES ||--o{ BALLS : records
  MATCHES ||--o{ PREDICTIONS : scopes
  MATCHES ||--o{ CHAT_MESSAGES : hosts
  MATCHES ||--o{ INNINGS_SUMMARIES : summarizes

  USERS {
    int id PK
    text email UK
    text name
    text password_hash
    text role "fan | admin"
    text created_at
  }

  MATCHES {
    text id PK
    text title
    text format
    text venue
    text team_a
    text team_b
    text toss
    text status "live | completed"
    int max_overs
    int current_innings
    int target
    int edition
    text result_text
  }

  BALLS {
    int id PK
    text match_id FK
    int seq "UNIQUE per match_id, monotonic"
    int edition "increments on loop restart"
    int innings "1 | 2"
    int over_num "0-indexed over"
    int ball_in_over
    int legal_ball "0 | 1"
    text batter
    text non_striker
    text bowler
    int runs_batter
    int runs_extras
    int runs_total
    text extra_type "wide | noball | bye | legbye"
    int is_wicket "0 | 1"
    text wicket_type
    text dismissed_player
    text commentary
    text commentary_source
    text event_time
  }

  PREDICTIONS {
    int id PK
    text match_id FK
    int edition
    int user_id FK
    int innings
    int over_num "1-indexed over"
    text bucket "0-5 | 6-10 | 11+"
    int actual_runs
    text actual_bucket
    int points "10 | 3 | 0"
    text status "pending | scored"
  }

  CHAT_MESSAGES {
    int id PK
    text match_id FK
    int user_id FK
    text user_name
    text user_role
    text text
    text created_at
  }

  INNINGS_SUMMARIES {
    int id PK
    text match_id FK
    int edition
    int innings
    text team
    text score_text
    text highlights_json "3 highlights"
    text source
  }
```

### Key Integrity Constraints & Indexes
- `UNIQUE(match_id, seq)` on `balls` ensures every delivery in a match has a unique, strictly increasing sequence number. When the `demo` match finishes and loops to a new `edition`, `seq` **never resets**, so reconnecting clients with `since=<seq>` stay consistent forever.
- `UNIQUE(match_id, edition, user_id, innings, over_num)` on `predictions` guarantees one prediction per fan per over at the database level (returning HTTP `409` on duplicates).
- `idx_balls_match_seq` makes `GET /api/matches/:id/balls?since=<seq>` and WebSocket replay queries fast ordered range scans.
- `idx_balls_match_innings_over` speeds up over-lock checks and end-of-over run totals.

---

## 4. Real-Time Delivery & Gap-Free Reconnect Replay

The WebSocket hub (`server/wsHub.js`) prevents lost, duplicated, or out-of-order balls when a client reconnects mid-over:

```mermaid
sequenceDiagram
  participant C as Client (last seq = 5)
  participant WS as wsHub.js
  participant DB as SQLite
  participant B as Pub/Sub Bus

  C->>WS: Connect /ws?matchId=demo&since=5
  Note over WS: Mark replaying=true, lastSeqSent=5<br/>Register in room BEFORE DB query
  WS->>DB: SELECT * FROM balls WHERE seq > 5 ORDER BY seq ASC
  B-->>WS: Live ball seq=8 arrives during query
  Note over WS: Buffered in client.liveBuffer
  DB-->>WS: Returns balls seq=6, 7
  WS-->>C: welcome (scorecard, summaries, replayCount=2)
  WS-->>C: ball seq=6 (replayed=true)
  WS-->>C: ball seq=7 (replayed=true)
  WS-->>C: replay_complete (lastSeq=7)
  Note over WS: Drain liveBuffer: skip any seq <= lastSeqSent
  WS-->>C: ball seq=8 (live)
  Note over WS: Set replaying=false
  B-->>WS: Live ball seq=9
  WS-->>C: ball seq=9 (live)
```

### Fan-Out Optimization
- Each event emitted from `pubsub.js` is JSON-serialized **once** per broadcast and reused across all open sockets in the match room.
- In our automated load test (`tests/load-50-clients.js`), all **50 simultaneous WebSocket clients** received every live ball in **~27 ms** max latency (target `< 1000 ms`), and dropped clients reconnecting with `since=5` replayed missed balls `[6..10]` in exact order.

---

## 5. Core Domain Flows

### Scorecard Accuracy (`server/cricket.js`)
- Only legal deliveries (`legal_ball = 1`) increment `legalBalls` and `overs` (`floor(legalBalls/6).(legalBalls%6)`).
- Wides do not count as balls faced by the batter.
- Byes and leg-byes add to team runs and extras, not to the bowler's runs conceded.
- Run outs increment team wickets but do not credit the bowler.

### Predictions & Leaderboard (`server/predictions.js`)
1. Client sends `POST /api/matches/:id/predictions { innings, over, bucket }`.
2. Server validates bucket (`0-5`, `6-10`, `11+`), checks `match.status === 'live'`, checks `innings >= match.currentInnings`, and checks **no ball** has been bowled in that over yet (first delivery locks the over → HTTP `409`).
3. DB `UNIQUE` constraint blocks duplicate submissions per fan per over (HTTP `409`).
4. When the 6th legal ball of an over is persisted, `scoreCompletedOver` sums `runs_total` for that over (including extras) and scores all pending predictions inside one SQLite transaction: **10** exact, **3** adjacent, **0** otherwise.
5. `pubsub` broadcasts a `leaderboard` event immediately.

### Fan Chat (`server/chat.js`)
1. Requires valid Bearer JWT (`401` otherwise).
2. Sliding-window rate limiter allows **5 messages per 10 seconds** per `user.id` (`429` + `Retry-After` header). Blocked moderated messages are checked after rate limiting so abusive spam cannot flood the moderator.
3. Local guardrail normalizes leetspeak/punctuation to catch profanity, harassment, hate speech, threats, and scam spam (`422 MODERATION_BLOCKED`). If an LLM API key is configured, a secondary LLM classifier runs with a 2.5 s timeout.
4. Approved messages persist in `chat_messages` and broadcast to the match room as `{ type: "chat", message }`.

### Auth & Roles (`server/auth.js`)
- Public `POST /api/auth/signup` ignores any client-supplied `role` field and always assigns `role = 'fan'`.
- `POST /api/matches/:id/simulate` requires both `requireAuth` (`401`) and `requireAdmin` (`403`).
- Passwords use per-user 16-byte random salt + `scryptSync` + `timingSafeEqual`.

---

## 6. AI Features & Anti-Hallucination Guardrails

1. **Non-blocking per-ball commentary (`server/ai.js`)**:
   - After `simulator.js` persists a ball and publishes the live `ball` event to WebSockets, commentary generation runs inside `setImmediate(...)` so LLM latency or failures never delay score updates.
   - Commentary is generated strictly from the single delivery's structured JSON, saved on the ball row, and pushed as `{ type: "commentary", seq, commentary }`.
2. **Grounded "Ask the match" (`POST /api/matches/:id/ask`)**:
   - **Layer 1 — Pre-flight refusal**: Regex guardrails immediately refuse questions stored ball data cannot answer (weather, salaries, biographies, injuries, betting/future predictions, unrelated trivia).
   - **Layer 2 — Grounded context**: Only structured scorecard stats computed directly from stored balls (`buildMatchFactsText`) are passed to the LLM.
   - **Layer 3 — Numeric verification**: `verifyNumericGrounding` extracts every number from the LLM output and checks it exists in the match facts (allowing only cricket literals `0, 1, 2, 3, 4, 6`). If any number is invented or the LLM errors, the server falls back to the deterministic data-backed answer engine.
3. **Innings Summary (G2)**:
   - On completion of innings 1 or 2, generates 3 grounded highlights asynchronously, stores them in `innings_summaries`, and broadcasts `{ type: "innings_summary", summary }`.

---

## 7. Horizontal Scaling (G1) & What Breaks First at 100,000 Fans

### Multi-Instance Setup (`docker-compose.yml`)
When `REDIS_URL` is set, `server/pubsub.js` switches from an in-memory `EventEmitter` to Redis Pub/Sub (`krikbuzz:events`). One instance runs `SIMULATOR_ENABLED=true` while additional WebSocket gateway instances run `SIMULATOR_ENABLED=false`, keeping every connected fan across instances synchronized.

### Bottlenecks at 100,000 Concurrent Fans & Mitigation Plan
| What Breaks First | Why | Fix |
| --- | --- | --- |
| **Single-process WS RAM & CPU** | ~100k open sockets consume several GB of RAM and saturate one Node.js event loop during broadcast bursts. | Scale stateless WS gateway pods behind an L4/L7 load balancer, fanning out events via Redis Pub/Sub (or NATS/Kafka for backpressure). |
| **SQLite single-writer lock & disk** | SQLite cannot scale write concurrency or serve multi-region read replicas cleanly. | Move to **PostgreSQL** (primary + read replicas) for durable balls/predictions/chat and keep the latest N balls in a **Redis Sorted Set** (`seq` as score) for fast reconnect replays. |
| **Reconnect storm ("thundering herd")** | When a mobile carrier drops 20k fans simultaneously, all reconnect and query `since=<seq>` at once. | Client jittered exponential backoff, batched replay limits, and CDN/edge short-TTL caching on `GET /api/matches/:id/balls?since=...`. |
| **In-memory chat rate limiter** | `SlidingWindowRateLimiter` lives in process memory, so limits reset per instance when scaled horizontally. | Move the sliding window counter into **Redis** (atomic Lua script or sorted set per `user_id`). |
| **LLM rate limits & cost** | Popular matches generate bursty Q&A and chat traffic. | Cache common Q&A intents per `latestSeq`, run deterministic moderation first, queue commentary with backpressure, and always keep the local grounded fallback enabled. |

---

## 8. Deployment & Verification

- **Containers / Hosting**: `Dockerfile` (Node 22 Alpine, creates `/app/data`), `railway.json`, `render.yaml`, `fly.toml`, and `docker-compose.yml` (2 instances + Redis).
- **Tests**:
  - `tests/unit.test.js` — scorecard rules, prediction scoring, rate limiter, moderation, AI grounding & refusal.
  - `tests/contract.test.js` — full HTTP + WebSocket contract end-to-end.
  - `tests/load-50-clients.js` — 50 concurrent WS clients `< 1 s` latency check + 10-client ordered replay check.
