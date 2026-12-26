# Krikbuzz Live

A live cricket match centre that any fan can follow from a phone: ball-by-ball scores, over predictions with a leaderboard, fan chat, AI commentary and "Ask the match". A built-in simulator keeps a demo match running all the time. The teams and players are invented.

**Live app: https://krikbuzz-live-u8ku.onrender.com**

It runs on a free server that sleeps when nobody has used it for 15 minutes. If the first visit shows an error or a blank page, wait a minute and reload.

| Live score and predictions | Scorecard | Ask the match |
| --- | --- | --- |
| ![Phone screen with the score, a prediction for the next over and ball-by-ball commentary](docs/images/live.png) | ![Phone screen with batting and bowling figures](docs/images/scorecard.png) | ![Phone screen where two questions are answered from match data and "Who will win?" is refused](docs/images/ask.png) |

![Desktop screen in dark mode with the score, commentary, predictions and leaderboard side by side](docs/images/desktop.png)

## Test logins

| Role | Email | Password |
| --- | --- | --- |
| Fan | `fan@krikbuzz.example` | `howzat-2026` |
| Admin | `admin@krikbuzz.example` | `umpire-198075f3` |

You can also sign up with any email, and nothing is sent to it. The admin login is made for reviewers. Log in with it and pick a match other than the demo to start and pause it. The demo itself can't be stopped.

## Feature status

| | Feature | Status | How it works | Code |
| --- | --- | --- | --- | --- |
| M1 | Auth and roles | Done | Passwords hashed with scrypt, 7-day tokens. The role is read from the database on every request, so only a real admin can use `simulate` | `server/src/auth.ts` |
| M2 | Live feed | Done | Every ball is stored with a `seq` that only goes up. The score is always worked out from the stored balls | `shared/scoring.ts`, `server/src/scorer.ts` |
| M3 | Realtime and replay | Done | `WS /ws?matchId=&since=` sends missed balls in order, then live ones, with no gap and no repeats | `server/src/hub.ts` |
| M4 | Predictions | Done | Locked by the over's first ball inside the database, one per fan per over, 10 or 3 points, live leaderboard | `server/src/predictions.ts` |
| M5 | Fan chat | Done | Realtime, 5 messages per 10 seconds, abuse blocked with 422 by a word list and then AI | `server/src/ai/moderation.ts` |
| M6 | AI | Done, within a free quota | A line for every ball, written after the ball has gone out. "Ask the match" answers only from stored data and refuses the rest. When the day's free AI quota is used up, templates and rules take over | `server/src/ai/` |
| M7 | Product quality | Done | Mobile first, dark mode, loading, empty and error states, keyboard and screen-reader support | `web/src/` |
| G1 | Two instances | Done, not in use on the live link | Redis pub/sub between servers. If the one bowling dies, another takes over. The free live link runs one server | `server/src/bus.ts`, `docker-compose.yml` |
| G2 | Innings summary | Done | A headline and 3 highlights when an innings ends | `server/src/ai/commentary.ts` |
| Bonus | Offline scorecard | Done | Installable PWA that opens the last scorecard without a network | `web/public/sw.js` |
| Bonus | Wicket alerts | Built, delivery to a phone not confirmed | Web push, even with the app closed. On an iPhone the app must first be added to the Home Screen | `server/src/push.ts` |
| Bonus | Voice | Built, not confirmed on a phone | Ask a question by speaking, in browsers with speech recognition | `web/src/Ask.tsx` |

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

[ARCHITECTURE.md](ARCHITECTURE.md) has the full explanation, the data model and the trade-offs.

## Test results

| Check | Result |
| --- | --- |
| 50 fans on the live link, 10 of them dropping out and rejoining | Every ball reached every fan, in order. Usually about 0.3 s, and 0.44 s at the slowest |
| 5,000 fans on one server, 1,000 of them dropping out (4-core machine shared with the test) | Every ball within 0.08 s |
| 50 fans across two servers with Redis | Every ball reached every fan |
| The bowling server killed mid-match | The other took over after a 5 second gap, with no ball lost |
| Contract, scoring, prediction and AI guardrail tests | All 112 pass |

The live app's AI was also tried by hand: it answered a Hinglish question, refused predictions, an outside player and an order to make up a score, and blocked insults and a scam in chat.

Not confirmed yet: a wicket alert arriving on a real phone, speaking a question on one, and the Docker Compose setup. The two-server test ran the same servers without Docker.

## Run it

You need Node 22 or later. Nothing else has to be installed.

```sh
git clone https://github.com/afzalansari12/krikbuzz-live.git && cd krikbuzz-live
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
docs/     Screenshots
```

## AI usage log

AI is used in two places: inside the product, and to build it.

**Inside the product.** Gemini 3.5 Flash-Lite writes commentary and innings summaries, chooses which lookup answers a question, and moderates chat. Groq or OpenRouter can take over if a key is set. [ARCHITECTURE.md](ARCHITECTURE.md#how-the-ai-is-kept-from-inventing-numbers) explains the limits placed on it.

**To build it.** The code, tests and documents were written by Claude (Claude Opus 5.6, in Claude Code) from the problem statement. The commits carry its name. The author gave the brief, chose to stay on free plans, set up the hosting and the keys, tried the app on an iPhone and approved releases.

| Stage | What the AI did | What was found and changed |
| --- | --- | --- |
| Scoring and simulator | Wrote the scoring rules, the ball simulator and their tests | |
| API and live feed | Wrote auth, the WebSocket hub, predictions, chat and contract tests | A Redis outage held up balls on the second server, so each server now also reads the database |
| Web client | Wrote the React app and the offline copy, and checked it in a browser | Commentary was missing after a reconnect, and is now fetched again |
| First live test | Ran 50 clients against the live link | Balls took about 0.95 s because of repeated database trips. One SQL statement brought it to about 0.33 s |
| AI features on a free key | Tested questions, chat and commentary on the live app | Commentary used up the quota, so it now has a daily limit. A hateful message got through when the quota was gone, so the word list was extended. A line contained the word "teamScore", so field names are now rejected |
| iPhone check | Fixed what the author reported | The wide mark could not be read on the scoreboard |
