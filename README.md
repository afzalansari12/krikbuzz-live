# Krikbuzz Live

A live cricket match centre that any fan can follow from a phone: ball-by-ball scores, over predictions with a leaderboard, fan chat, AI commentary and "Ask the match". A built-in simulator keeps a demo match running all the time. The teams and players are invented.

**Live app: https://krikbuzz-live-u8ku.onrender.com**

It runs on a free server that sleeps when nobody has used it for 15 minutes. If the first visit shows an error or a blank page, wait a minute and reload.

| Live score and predictions | Scorecard | Ask the match |
| --- | --- | --- |
| ![Phone screen with the score, a prediction for the next over and ball-by-ball commentary](docs/images/live.png) | ![Phone screen with batting and bowling figures](docs/images/scorecard.png) | ![Phone screen where two questions are answered from match data and "Who will win?" is refused](docs/images/ask.png) |

![Desktop screen in dark mode with the score, commentary, predictions and leaderboard side by side](docs/images/desktop.png)

## What was asked for, and where it is

| | Requirement | How it is met | Code |
| --- | --- | --- | --- |
| M1 | Auth and roles | Passwords hashed with scrypt, 7-day tokens. The role is read from the database on every request, so only a real admin can use `simulate` | `server/src/auth.ts` |
| M2 | Live feed | Every ball is stored with a `seq` that only goes up. The score is always worked out from the stored balls | `shared/scoring.ts`, `server/src/scorer.ts` |
| M3 | Realtime and replay | `WS /ws?matchId=&since=` sends missed balls in order, then live ones, with no gap and no repeats | `server/src/hub.ts` |
| M4 | Predictions | Locked by the over's first ball inside the database, one per fan per over, 10 or 3 points, live leaderboard | `server/src/predictions.ts` |
| M5 | Fan chat | Realtime, 5 messages per 10 seconds, abuse blocked with 422 by a word list and then AI | `server/src/ai/moderation.ts` |
| M6 | AI | A line for every ball, written after the ball has gone out. "Ask the match" answers only from stored data and refuses the rest | `server/src/ai/` |
| M7 | Product quality | Mobile first, dark mode, loading, empty and error states, keyboard and screen-reader support | `web/src/` |
| G1 | Two instances | Redis pub/sub between servers. If the one bowling dies, another takes over | `server/src/bus.ts`, `docker-compose.yml` |
| G2 | Innings summary | A headline and 3 highlights when an innings ends | `server/src/ai/commentary.ts` |
| Bonus | Wicket alerts | Web push, even with the app closed | `server/src/push.ts` |
| Bonus | Offline scorecard | Installable PWA that opens the last scorecard without a network | `web/public/sw.js` |
| Bonus | Voice | Ask a question by speaking, in browsers with speech recognition | `web/src/Ask.tsx` |

## How it works

```mermaid
flowchart LR
  Sim[Ball simulator] -->|1. store with next seq| DB[(Postgres)]
  Sim -->|2. publish| Bus[Redis or in-process bus]
  Bus --> Hub[WebSocket hub]
  Hub -->|3. every ball, under a second| Fans[Fans' phones]
  Fans -->|reconnect with last seq| Hub
  Hub -->|missed balls| DB
  Sim -.->|4. afterwards, never blocking| AI[Commentary and summaries]
  AI -.-> Bus
  Fans -->|predict, chat, ask| API[API]
  API --> DB
  API <-->|moderate, choose a lookup| LLM[Gemini, Groq or OpenRouter]
  AI <--> LLM
```

- **A fan who reconnects** sends the `seq` of the last ball they have. The server sends everything after it from storage, and goes live in the same step in which it finds nothing left to send, so no ball falls in between.
- **The AI can't invent a stat in an answer**, because it never writes one. It only picks which lookup to run, and the server writes the sentence from stored balls. Commentary is checked against the ball's facts, and a line with any other number or name is replaced by a template.
- **At 100,000 fans** the sending loop of a single server breaks first. The answer is more servers with Redis between them, which is already supported.

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) has the full explanation.

## Test results

| Check | Result |
| --- | --- |
| 50 fans on the live link, 10 of them dropping out and rejoining | Every ball reached every fan, in order. Usually about 0.3 s, and 0.44 s at the slowest |
| 5,000 fans on one server, 1,000 of them dropping out (4-core machine shared with the test) | Every ball within 0.08 s |
| 50 fans across two servers with Redis | Every ball reached every fan |
| The bowling server killed mid-match | The other took over after a 5 second gap, with no ball lost |
| Contract, scoring, prediction and AI guardrail tests | All 112 pass |

The live app's AI was also tried by hand: it answered a Hinglish question, refused predictions, an outside player and an order to make up a score, and blocked insults and a scam in chat.

Not tested yet: a wicket alert arriving on a real phone, speaking a question, and the Docker Compose setup. The two-server test ran the same servers without Docker.

## Run it

You need Node 22 or later. Nothing else has to be installed.

```sh
npm install
npm run dev        # http://localhost:5173, with reload
```

For the production build:

```sh
npm run build
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD=choose-one npm start   # http://localhost:8080
```

Without `DATABASE_URL`, data is kept in a built-in Postgres (PGlite) under `data/`. Without an AI key, or when its free quota is used up, commentary comes from templates, "Ask the match" understands plainly worded questions, and chat is checked against a word list. All settings are in `.env.example`. The server reads real environment variables, so to use a file run `node --env-file=.env dist/server.js`.

## Check it

```sh
npm test                                              # rules, contract, AI guardrails
npm run typecheck
npm run loadtest -- https://your-link --clients 50    # every ball to every fan, with drop-outs
docker compose up --build                             # two servers with Postgres and Redis
npm run loadtest -- http://localhost:8081,http://localhost:8082
```

## Put it online

The app is one Node process that serves the site, the API and the WebSocket. It needs a host that keeps a process running, so serverless hosts won't do.

**Render with Neon.** Create a Postgres database at Neon, then in Render choose New, Blueprint and pick this repository. `render.yaml` asks for:

| Setting | Value |
| --- | --- |
| `DATABASE_URL` | The Neon connection string |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | The admin account to create |
| `GEMINI_API_KEY` | A key from Google AI Studio |

Limits of the free plans, as published in December 2026:

- Render's free service sleeps after 15 minutes without traffic and takes about a minute to wake. The match stops while it sleeps and carries on from the last ball. To keep the match running through a review without paying, let a free uptime monitor such as UptimeRobot open `/api/health` every 5 minutes, and stop it afterwards.
- Neon's free plan has 100 compute hours a month, about 400 hours of this app. It suits a service that sleeps, not one kept awake all month, which is why the monitor should run only for the review.
- Free AI quotas are small. Gemini 3.5 Flash-Lite was reported at 500 requests a day in November 2026. The app batches commentary, asks for it only while someone is watching, and stops at `COMMENTARY_CALLS_PER_DAY`. After that it uses templates. With a paid key, set `COMMENTARY_CALLS_PER_DAY` to 8000 to cover a full day.

**Keep the database close.** Every ball is stored before it is sent, which takes one trip to the database. Pick the same region for both: Singapore in Neon matches `render.yaml`.

Any other host that runs a `Dockerfile` works too. With one server and a persistent disk mounted at `/app/data`, you can leave `DATABASE_URL` out.

## API

Send `Authorization: Bearer <token>` where a login is needed. Errors are `{ "error": "...", "code": "..." }`.

| Route | Login | Notes |
| --- | --- | --- |
| `GET /api/health` | | `{ "status": "ok" }` |
| `POST /api/auth/signup` `{email, password, name}` | | 201 with `{ token, user }`. 409 if the email is taken |
| `POST /api/auth/login` `{email, password}` | | `{ token, user }` |
| `GET /api/ai` | | Which AI models are set and how they last answered |
| `GET /api/matches`, `GET /api/matches/:id` | | Score, target, `lastSeq` and `nextOver`, the over open for predictions |
| `GET /api/matches/:id/balls?since=<seq>` | | `{ balls }`, every ball after `since`, plus their commentary |
| `POST /api/matches/:id/predictions` `{innings, over, bucket}` | Fan | 409 `over_locked` or `already_predicted` |
| `GET /api/matches/:id/predictions` | Fan | Your own picks |
| `GET /api/matches/:id/leaderboard` | | `{ leaderboard }`, across all rounds of the match |
| `GET`, `POST /api/matches/:id/chat` `{text}` | To post | 422 if blocked, 429 after 5 messages in 10 seconds |
| `DELETE /api/matches/:id/chat/:messageId` | Fan | Your own message, or any as admin |
| `POST /api/matches/:id/ask` `{question}` | Fan | `{ answer, answered, lookups, planner }` |
| `POST /api/matches/:id/simulate` | Admin | `{action: "start" \| "stop" \| "step", intervalMs?, balls?}`. The demo can't be stopped |
| `WS /ws?matchId=<id>&since=<seq>` | | Missed balls, then live ones |

**Overs count from 1.** The first over is `over: 1` both in a ball and in a prediction. `score.overs` is written the cricket way, such as `"3.4"`.

**Seq never resets.** The demo starts a new round when a match ends, with a new `round` number, while `seq` keeps climbing. The last 12 finished rounds (about two hours) are kept. Older balls are deleted so that an endless match doesn't fill the disk. Predictions, points and chat are kept.

Socket messages have a `type`: `hello`, `ball`, `ready` (replay done, now live), `commentary`, `summary`, `chat`, `leaderboard`, `viewers`, `status`. Leave out `since` to get only new balls.

## Code

```
shared/   Types and scoring rules, used by both server and client
server/   API, WebSocket hub, simulator, AI
web/      React client and service worker
scripts/  Load test
docs/     How it works and where it breaks
```
