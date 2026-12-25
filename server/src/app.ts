import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { randomBytes } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import type { ChatMessage, MatchSetup, User } from "../../shared/types.ts";
import { ask } from "./ai/ask.ts";
import { Commentator } from "./ai/commentary.ts";
import { LlmChain, type Llm } from "./ai/llm.ts";
import { moderate } from "./ai/moderation.ts";
import { Auth } from "./auth.ts";
import { Bus } from "./bus.ts";
import type { Config } from "./config.ts";
import { openDb, settingOr } from "./db.ts";
import { HttpError } from "./errors.ts";
import { Hub } from "./hub.ts";
import { Limiter } from "./limiter.ts";
import { LiveMatch } from "./matches.ts";
import { Predictions } from "./predictions.ts";
import { Push } from "./push.ts";
import { Runner } from "./runner.ts";
import { Scorer, type Bowled } from "./scorer.ts";
import { MATCHES } from "./teams.ts";

export interface App {
  server: Server;
  close(): Promise<void>;
}

const CHAT_MAX = 280;
const QUESTION_MAX = 300;

export async function createApp(config: Config, opts: { llm?: Llm; webDir?: string } = {}): Promise<App> {
  const db = await openDb(config.databaseUrl, config.dataDir);
  const bus = new Bus();
  await bus.connect(config.redisUrl);
  const llm = opts.llm ?? new LlmChain();
  const secret = config.jwtSecret ?? (await settingOr(db, "jwt_secret", () => randomBytes(48).toString("base64url")));
  const auth = new Auth(db, secret);
  if (config.admin) await auth.ensureAdmin(config.admin.email, config.admin.password);
  const limiter = new Limiter(bus.redis);
  const predictions = new Predictions(db);
  const push = new Push(db);
  await push.init();
  const scorer = new Scorer(db, bus.serverId, config.retainRounds);
  await scorer.seed(config.ballIntervalMs);

  const matches = new Map<string, LiveMatch>();
  const hub: Hub = new Hub(
    new Map(MATCHES.map((m: MatchSetup) => {
      const match = new LiveMatch(m, db, config.retainRounds, (mm, ball, frame) => hub.broadcastBall(mm, ball.seq, frame));
      matches.set(m.id, match);
      return [m.id, match];
    })),
    bus,
  );
  for (const m of matches.values()) await m.load();

  bus.on((event) => {
    switch (event.type) {
      case "ball":
        void matches.get(event.matchId)?.ingest(event).catch(() => {});
        return;
      case "presence":
        return hub.setPresence(event.server, event.counts);
      case "commentary":
        matches.get(event.matchId)?.commentary.set(event.ballSeq, { ballSeq: event.ballSeq, text: event.text, source: event.source });
        break;
      case "summary": {
        const { type: _t, matchId, ...summary } = event;
        matches.get(matchId)?.addSummary(summary);
        break;
      }
    }
    if ("matchId" in event) hub.broadcast(event.matchId, event);
  });

  const commentator = new Commentator(
    llm,
    { intervalMs: config.commentaryIntervalMs, callsPerDay: config.commentaryCallsPerDay },
    async (day) => {
      const [row] = await db.query<{ value: string }>(
        `insert into settings (key, value) values ('commentary_calls:' || $1::text, '1')
         on conflict (key) do update set value = (settings.value::int + 1)::text returning value`,
        [day],
      );
      return Number(row!.value);
    },
    (id) => hub.viewers(id) > 0,
    async (match, lines) => {
      for (const line of lines) {
        await db.query(
          `insert into commentary (match_id, ball_seq, text, source) select $1, $2, $3, $4
           where exists (select 1 from balls where match_id = $1 and seq = $2) on conflict do nothing`,
          [match.id, line.ballSeq, line.text, line.source],
        );
        bus.publish({ type: "commentary", matchId: match.id, ...line });
      }
    },
  );

  /** The ball is already stored. It goes to the fans first, and everything slower follows on its own. */
  const onBowled = async (match: LiveMatch, { ball, settled, state }: Bowled): Promise<void> => {
    bus.publish(ball);
    await match.ingest(ball);
    commentator.add(match, ball, state);
    const later = (work: Promise<unknown>) => void work.catch((err: Error) => console.error("[after ball]", err.message));
    if (settled) later(predictions.leaderboard(match.id, 20).then((leaderboard) => bus.publish({ type: "leaderboard", matchId: match.id, leaderboard })));
    if (ball.wicket) later(push.wicket(match, ball));
    if (ball.inningsEnd) {
      const inn = state.innings[ball.innings - 1]!;
      later(commentator.summarise(match, ball.round, inn, ball.innings === 2 ? state.target : null).then(async (s) => {
        await db.query(
          `insert into innings_summaries (match_id, round, innings, headline, highlights, source) values ($1, $2, $3, $4, $5, $6) on conflict do nothing`,
          [match.id, s.round, s.innings, s.headline, JSON.stringify(s.highlights), s.source],
        );
        bus.publish({ type: "summary", matchId: match.id, ...s });
      }));
    }
  };

  const runner = new Runner(db, matches, scorer, onBowled);

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy);
  app.use((_req, res, next) => {
    res.set({
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "same-origin",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
    });
    next();
  });

  const api = express.Router();
  // Auth is a bearer token and never a cookie, so other origins can safely be let in.
  api.use((req, res, next) => {
    res.set({ "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, content-type", "Access-Control-Allow-Methods": "GET, POST, DELETE", "Cache-Control": "no-store" });
    if (req.method === "OPTIONS") res.sendStatus(204);
    else next();
  });
  api.use(express.json({ limit: "10kb" }));

  const body = (req: Request): Record<string, unknown> =>
    req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const matchOf = (req: Request): LiveMatch => {
    const match = matches.get(String(req.params.id));
    if (!match) throw new HttpError(404, "match_not_found", "There is no match with that id.");
    return match;
  };
  const fan = (req: Request): Promise<User> => auth.userFor(req.headers.authorization);

  api.get("/health", async (_req, res) => {
    await db.query("select 1");
    res.json({ status: "ok" });
  });

  api.get("/ai", (_req, res) => {
    res.json({ providers: llm instanceof LlmChain ? llm.status() : [] });
  });

  api.post("/auth/signup", async (req, res) => {
    await limiter.take(`signup:${req.ip}`, 200, 60_000, "Too many sign-ups from here. Try again in a minute.");
    res.status(201).json(await auth.signup(body(req)));
  });
  api.post("/auth/login", async (req, res) => {
    const email = String(body(req).email ?? "").trim().toLowerCase().slice(0, 254);
    await limiter.take(`login:${req.ip}:${email}`, 20, 60_000, "Too many tries. Wait a minute and log in again.");
    res.json(await auth.login(body(req)));
  });
  api.get("/auth/me", async (req, res) => {
    res.json({ user: await fan(req) });
  });

  api.get("/matches", (_req, res) => {
    res.json({ matches: [...matches.values()].map((m) => m.summary()) });
  });
  api.get("/matches/:id", (req, res) => {
    const match = matchOf(req);
    res.json({ match: match.summary(), summaries: [...match.summaries.values()], viewers: hub.viewers(match.id) });
  });
  api.get("/matches/:id/balls", (req, res) => {
    const match = matchOf(req);
    const since = req.query.since === undefined ? 0 : Number(req.query.since);
    if (!Number.isInteger(since) || since < 0) throw new HttpError(400, "invalid_since", "since must be a whole number, 0 or more.");
    const balls = match.ballsAfter(since);
    res.json({ balls, commentary: balls.flatMap((b) => match.commentary.get(b.seq) ?? []), lastSeq: match.lastSeq, oldestSeq: match.oldestSeq });
  });

  api.post("/matches/:id/predictions", async (req, res) => {
    const user = await fan(req);
    res.status(201).json({ prediction: await predictions.place(matchOf(req), user, body(req)) });
  });
  api.get("/matches/:id/predictions", async (req, res) => {
    const user = await fan(req);
    res.json({ predictions: await predictions.mine(matchOf(req), user) });
  });
  api.get("/matches/:id/leaderboard", async (req, res) => {
    res.json({ leaderboard: await predictions.leaderboard(matchOf(req).id) });
  });

  api.get("/matches/:id/chat", async (req, res) => {
    const rows = await db.query(
      `select c.id, c.user_id, u.name, c.text, c.ts from chat_messages c join users u on u.id = c.user_id
       where c.match_id = $1 order by c.id desc limit 50`,
      [matchOf(req).id],
    );
    res.json({ messages: rows.reverse().map(toChat) });
  });
  api.post("/matches/:id/chat", async (req, res) => {
    const user = await fan(req);
    const match = matchOf(req);
    const text = body(req).text;
    if (typeof text !== "string" || !text.trim()) throw new HttpError(400, "invalid_text", "Write a message first.");
    if (text.trim().length > CHAT_MAX) throw new HttpError(400, "too_long", `Keep messages to ${CHAT_MAX} characters.`);
    await limiter.take(`chat:${user.id}`, 5, 10_000, "You can send 5 messages every 10 seconds. Take a breath.");
    const verdict = await moderate(llm, text.trim());
    if (!verdict.allow) throw new HttpError(422, "message_blocked", "That message wasn't sent because it looks abusive. Keep it about the cricket.");
    const [row] = await db.query("insert into chat_messages (match_id, user_id, text, ts) values ($1, $2, $3, $4) returning id, ts", [match.id, user.id, text.trim(), Date.now()]);
    const message = toChat({ ...row, user_id: user.id, name: user.name, text: text.trim() });
    bus.publish({ type: "chat", matchId: match.id, message });
    res.status(201).json({ message });
  });

  // No check catches everything, so an admin can take a message down, and a fan can take back their own.
  api.delete("/matches/:id/chat/:message", async (req, res) => {
    const user = await fan(req);
    const match = matchOf(req);
    const id = Number(req.params.message);
    if (!Number.isInteger(id)) throw new HttpError(400, "invalid_message", "That isn't a message id.");
    const [row] = await db.query("select user_id from chat_messages where id = $1 and match_id = $2", [id, match.id]);
    if (!row) throw new HttpError(404, "message_not_found", "That message is already gone.");
    if (row.user_id !== user.id && user.role !== "admin") throw new HttpError(403, "not_yours", "You can only remove your own messages.");
    await db.query("delete from chat_messages where id = $1", [id]);
    bus.publish({ type: "chat-removed", matchId: match.id, id });
    res.sendStatus(204);
  });

  api.post("/matches/:id/ask", async (req, res) => {
    const user = await fan(req);
    const match = matchOf(req);
    const question = body(req).question;
    if (typeof question !== "string" || !question.trim()) throw new HttpError(400, "invalid_question", "Ask a question first.");
    if (question.length > QUESTION_MAX) throw new HttpError(400, "too_long", `Keep questions to ${QUESTION_MAX} characters.`);
    await limiter.take(`ask:${user.id}`, 12, 60_000, "You can ask 12 questions a minute. Try again shortly.");
    res.json(await ask(llm, question.trim(), match.state));
  });

  api.post("/matches/:id/simulate", async (req, res) => {
    const user = await fan(req);
    if (user.role !== "admin") throw new HttpError(403, "admin_only", "Only an admin can control the simulator.");
    const match = matchOf(req);
    const { action = "start", balls = 1, intervalMs } = body(req);
    if (action === "step") {
      if (!Number.isInteger(balls) || (balls as number) < 1 || (balls as number) > 60) throw new HttpError(400, "invalid_balls", "balls must be from 1 to 60.");
      for (let i = 0; i < (balls as number); i++) {
        const result = await scorer.bowl(match, { lease: false });
        if (result) await onBowled(match, result);
      }
    } else if (action === "start") {
      if (intervalMs !== undefined && (!Number.isInteger(intervalMs) || (intervalMs as number) < 200 || (intervalMs as number) > (match.loops ? 2900 : 60_000))) {
        throw new HttpError(400, "invalid_interval", `intervalMs must be from 200 to ${match.loops ? 2900 : 60_000}.`);
      }
      if (match.status !== "live" || intervalMs !== undefined) await scorer.setRunning(match.id, true, intervalMs as number | undefined);
      match.status = "live";
    } else if (action === "stop") {
      if (match.loops) throw new HttpError(409, "always_live", "The demo match is always live and can't be stopped.");
      if (match.status === "live") {
        await scorer.setRunning(match.id, false);
        match.status = "scheduled";
      }
    } else throw new HttpError(400, "invalid_action", "action must be start, stop or step.");
    if (action !== "step") bus.publish({ type: "status", matchId: match.id, status: match.status });
    res.json({ match: match.summary() });
  });

  api.get("/push/key", (_req, res) => {
    res.json({ publicKey: push.publicKey });
  });
  api.post("/matches/:id/push", async (req, res) => {
    const user = await fan(req);
    res.status(201).json(await push.subscribe(matchOf(req), user, body(req)));
  });
  api.delete("/matches/:id/push", async (req, res) => {
    const user = await fan(req);
    await push.unsubscribe(matchOf(req), user);
    res.sendStatus(204);
  });
  api.use((_req, _res) => {
    throw new HttpError(404, "not_found", "There is nothing at that address.");
  });
  app.use("/api", api);

  const webDir = opts.webDir ?? path.resolve("dist/web");
  if (existsSync(webDir)) {
    app.use("/assets", express.static(path.join(webDir, "assets"), { immutable: true, maxAge: "1y", fallthrough: false }));
    app.use(express.static(webDir, { setHeaders: (res) => res.set("Cache-Control", "no-cache") }));
    app.get("/{*path}", (_req, res) => res.set("Cache-Control", "no-cache").sendFile(path.join(webDir, "index.html")));
  }

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      if (err.retryAfterMs) res.set("Retry-After", String(Math.ceil(err.retryAfterMs / 1000)));
      res.status(err.status).json({ error: err.message, code: err.code });
    } else if (typeof err?.status === "number" && err.status < 500) {
      res.status(err.status).json({ error: err.status === 413 ? "That request is too large." : "That request couldn't be read.", code: "bad_request" });
    } else {
      console.error("[api]", err);
      res.status(500).json({ error: "Something broke on our side. Try again.", code: "server_error" });
    }
  });

  const server = createServer(app);
  hub.attach(server);
  runner.start();
  console.log(`[ai] ${llm instanceof LlmChain && llm.names.length ? llm.names.join(", then ") : "no model set, using templates and rules"}`);

  return {
    server,
    async close() {
      await runner.stop();
      commentator.close();
      hub.close();
      limiter.close();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await bus.close();
      await db.close();
    },
  };
}

const toChat = (r: Record<string, any>): ChatMessage => ({ id: Number(r.id), userId: r.user_id, name: r.name, text: r.text, ts: Number(r.ts) });
