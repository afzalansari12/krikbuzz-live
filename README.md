# Krikbuzz Live

A live cricket match centre: ball-by-ball scores, over predictions with a leaderboard, fan chat, AI commentary and "Ask the match". A built-in simulator keeps a demo match running all the time. The teams and players are invented.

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

Without `DATABASE_URL`, data is kept in a built-in Postgres (PGlite) under `data/`. Without an AI key, commentary comes from templates, "Ask the match" understands plainly worded questions, and chat is checked against a word list. All settings are in `.env.example`. The server reads real environment variables, so to use a file run `node --env-file=.env dist/server.js`.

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

- Render's free service sleeps after 15 minutes without traffic and takes about a minute to wake. The match stops while it sleeps and carries on from the last ball. Open the link before a review, or use a paid instance for a match that is truly always live.
- Neon's free plan has 100 compute hours a month, about 400 hours of this app. It suits a service that sleeps, not one kept awake all month.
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

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains the design.
