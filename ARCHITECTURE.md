# How Krikbuzz Live works

## Diagram

```mermaid
flowchart TB
  subgraph Phone[Fan's phone]
    UI[React app] --- SW[Service worker: offline copy and wicket alerts]
  end
  subgraph Server[Node server, one or more]
    API[HTTP API: auth, predictions, chat, ask]
    Hub[WebSocket hub]
    Runner[Runner and scorer: bowls the match while it holds the lease]
    AIw[Commentary and summaries]
  end
  UI -->|HTTPS| API
  UI <-->|WebSocket, since=seq| Hub
  Runner -->|1. store the ball| PG[(Postgres)]
  Runner -->|2. publish| Bus{{Redis, or in memory for one server}}
  Bus -->|3. every ball| Hub
  Runner -.->|4. afterwards| AIw
  AIw -.->|a line for the ball| Bus
  API --> PG
  Hub -->|missed balls| PG
  AIw <--> LLM[Gemini, Groq or OpenRouter]
  API <-->|moderate chat, choose a lookup| LLM
  Runner -.->|wicket| Push[Web push service] -.-> SW
```

## Data model

```mermaid
erDiagram
  users ||--o{ predictions : makes
  users ||--o{ chat_messages : writes
  users ||--o{ push_subscriptions : "turns on"
  matches ||--o{ balls : has
  matches ||--o{ predictions : on
  matches ||--o{ chat_messages : in
  matches ||--o{ innings_summaries : has
  matches ||--o{ push_subscriptions : for
  balls ||--o| commentary : "is described by"
  users {
    text id PK
    text email UK
    text password_hash
    text role "fan or admin"
  }
  matches {
    text id PK
    text status
    int round
    int last_seq
    int next_over "the over open for predictions"
    text sim_owner "the server that bowls"
  }
  balls {
    text match_id PK
    int seq PK
    int round
    int innings
    int over_no
    boolean legal
    jsonb body "the ball as it is sent"
  }
  commentary {
    text match_id PK
    int ball_seq PK
    text text
    text source "ai or template"
  }
  predictions {
    bigint id PK
    text user_id FK
    int round
    int innings
    int over_no
    text bucket
    text status
    int points
  }
  chat_messages {
    bigint id PK
    text user_id FK
    text text
  }
  innings_summaries {
    text match_id PK
    int round PK
    int innings PK
    text headline
    jsonb highlights
  }
  push_subscriptions {
    text endpoint PK
    text match_id PK
    int round
  }
```

The full schema is in `server/src/db.ts`. Three keys carry the main promises:

- `balls (match_id, seq)` is the primary key, so a ball can't be stored twice and replay is a simple range read.
- `predictions (match_id, user_id, round, innings, over_no)` is unique, so a fan gets one prediction per over.
- `matches.next_over` moves in the same statement that stores an over's first ball, so the lock and the ball can't disagree.

There is also a small `settings` table for generated keys and the daily AI count.

## The path of one ball

1. Each server runs `runner.ts`, but only the one holding the match's lease bowls.
2. `Scorer.bowl()` rolls the ball and gives it the next `seq`. One SQL statement stores it, scores the over if it ended, and moves the "next open over" on. All of it is saved, or none, in a single trip to the database. The statement applies only if the match is still at the ball this server expects.
3. After the commit, the ball goes to the fans on this server and, through Redis, to the other servers.
4. Only then do the slower things start: commentary, wicket alerts, the leaderboard and the innings summary. None of them can hold up a ball.

The state of a match is never stored on its own. It is always the stored balls run through `applyBall()` in `shared/scoring.ts`. The server, the scorecard on the phone and "Ask the match" all use that one function, so they can't disagree.

## How a fan who drops out gets the missed balls

The client remembers the `seq` of the last ball it applied and reconnects with `since=<seq>`.

The server marks the new connection "not live" and sends stored balls after that seq, in chunks. When none are left, it marks the connection live. The check for "none left" and the switch happen in one step with nothing awaited between them. Node runs one thing at a time, so a new ball either arrives before the check and is replayed, or after it and is sent live. It can't be lost or sent twice.

Four more safeguards:

- **Redis can drop a message.** Each server knows the last seq it has. When a ball arrives with a gap before it, the server reads the missing ones from the database first.
- **A phone can hold a dead socket.** The client sends a ping every 15 seconds and reconnects if nothing comes back.
- **A tab in the background rests.** After a minute it closes its socket, and it asks for the missed balls when the fan returns. This also saves AI quota, since commentary is written by AI only while someone is watching.
- **A slow phone can't slow others.** A connection with 2 MB waiting is closed. It reconnects and catches up.

Reconnects wait a random time, so fans don't all return in the same instant after a restart.

## Predictions

The lock isn't a clock or a check in the code before the insert. The insert itself reads the match row that the first ball of an over updates, and takes a shared lock on it. A prediction and a first ball therefore happen one after the other, never at once. A unique key on fan, round, innings and over stops doubles, even when ten requests arrive together. If an innings ends early, predictions for overs that were never bowled are void.

## How the AI is kept from inventing numbers

**Ask the match.** The model never writes the answer. It gets the question and a list of lookups such as `top_scorer` and `bowler`, and replies with the names of the lookups to run. The server checks the reply against the real players and overs, runs the lookups on the stored balls and writes the sentence itself. No text from the model reaches the fan. If the question needs something the lookups don't cover, the answer is a refusal. A model can still pick the wrong lookup, which gives a true answer to a slightly different question.

**Commentary and innings summaries.** Here the model does write, from a small set of facts. Before a line is used, `facts.ts` checks that:

- every number, in digits or words, is in the facts
- every player and team named is in the facts
- it doesn't claim a wicket, boundary or six that didn't happen
- it doesn't mention a delivery type or field position other than the ball's, or things that aren't in the data, such as the crowd

A line that fails is replaced by a template. In a summary, each highlight is checked against its own fact, so one player's score can't move to another. The checks can't catch every wrong adjective. They are strict about numbers, names and events.

**Chat.** A word list runs first, with common disguises and patterns of hate against groups, then the model. The message goes to the model as JSON data and only a yes or no comes back, so a message that gives the model orders changes nothing else. If every model is down, the word list decides alone, because holding all messages would close the chat.

Each AI line carries `source: "ai"` or `"template"`, and the app labels the AI ones.

## What breaks first at 100,000 fans

Measured on one server process, with the server and the 5,000 test clients sharing a 4-core machine: every ball reached all 5,000 within 78 ms, with 1,000 of them dropping and rejoining. The figures below that go beyond this are estimates.

1. **The fan-out loop on one server.** Sending is one loop on one thread. At 5,000 fans a ball takes tens of milliseconds. At 100,000 on one process it would take a second or more, and the memory for the sockets would run to several gigabytes. So this breaks first. The fix is already in place: run more servers behind a load balancer, with `REDIS_URL` set. About 10 servers of 10,000 fans each is a sensible start.
2. **Everyone reconnecting at once.** If a server dies, its fans land on the others together. The replay comes from memory, not the database, and the random wait spreads it out, but TLS handshakes will still peak.
3. **The start of an over.** Predictions arrive in a burst just before an over locks, and they share a lock with the ball. At tens of thousands in a few seconds they would delay the ball. The fix would be to take predictions into a Redis stream, stamped on arrival, and store them in batches.
4. **The leaderboard.** It is added up from all predictions each time an over ends. With a lot of history, keep running totals per fan instead.
5. **Chat.** One busy room sends every message to everyone: 100 messages a second to 100,000 fans is 10 million sends. It would need sampling or smaller rooms.

The first page load is a smaller worry, since the files can sit on a CDN.

## If something fails

| What | What happens |
| --- | --- |
| The bowling server crashes | Another takes over when the lease runs out. In a test with a hard kill, the gap between two balls was 5 seconds, once. A normal shutdown hands over at once |
| Redis goes down | Every server also looks in the database twice a second, so balls still reach all fans, a little later. Chat and commentary stay on the server they came from. Rate limits count per server |
| The database goes down | No balls are bowled, and the server keeps trying. Fans stay connected |
| The AI is slow, down or out of quota | Templates, rules and the word list take over. Commentary backs off on its own, so it can't use up the turns of "Ask the match" and chat |

## Trade-offs

| Choice | What it gives | What it costs |
| --- | --- | --- |
| Store a ball before sending it | A fan can never see a ball that replay doesn't have | Every ball waits for one trip to the database, about 0.2 s on the free live link |
| Work the score out from the balls each time | One set of rules, so server, phone and answers can't disagree | A server replays the round when it starts, and a phone when it opens |
| The AI picks a lookup and never writes the answer | No invented numbers | Only questions that a lookup covers get an answer |
| Commentary after the ball, in batches | The feed never waits, and a free key lasts longer | A line can appear several seconds after its ball |
| When the AI is unavailable, chat goes on with the word list | Chat stays open | Abuse that needs judgement can get through |
| One bowling server, chosen by a lease in the database | No extra service to run | A crash causes a gap of about 5 seconds |
| Keep only the last 12 finished rounds of balls | An endless match can't fill the disk | Older scorecards are gone. Points are kept |
| 7-day tokens that hold only the user id | Admin rights can be taken away at once, since the role is read each time | One small query per request, and no way to log out other devices |
| Wicket alerts last for one game | A phone doesn't buzz all night, since the demo never ends | Fans turn them on again for the next game |
| A simple simulator | Extras, strike changes, free hits and bowling limits are right | Run-outs are simplified: only the striker is run out, coming back for a second |

Passwords are hashed with scrypt.
