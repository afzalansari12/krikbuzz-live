import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bucketFor, foldBalls, pointsFor, scoreOf, currentInnings } from "../../shared/scoring.ts";
import type { Ball, Bucket } from "../../shared/types.ts";
import { MATCHES } from "../src/teams.ts";
import { range, startApp } from "./helpers.ts";

let t: Awaited<ReturnType<typeof startApp>>;
beforeAll(async () => void (t = await startApp()));
afterAll(() => t.app.close());

const step = (id: string, balls: number, token: string) => t.post(`/matches/${id}/simulate`, { action: "step", balls }, token);

/** Bowls until the next over is about to start. */
async function toOverEnd(id: string, token: string) {
  for (;;) {
    await step(id, 1, token);
    const balls: Ball[] = (await t.get(`/matches/${id}/balls?since=0`)).body.balls;
    if (balls.at(-1)!.overEnd) return balls;
  }
}

describe("auth and roles", () => {
  it("is healthy", async () => {
    expect(await t.get("/health")).toMatchObject({ status: 200, body: { status: "ok" } });
  });
  it("signs up and logs in", async () => {
    const me = { email: "Asha@Test.dev", password: "secret-pass", name: "Asha" };
    const up = await t.post("/auth/signup", me);
    expect(up.status).toBe(201);
    expect(up.body.user).toMatchObject({ email: "asha@test.dev", name: "Asha", role: "fan" });
    expect(JSON.stringify(up.body)).not.toContain("password");
    expect((await t.post("/auth/signup", me)).status).toBe(409);
    const login = await t.post("/auth/login", me);
    expect(login.status).toBe(200);
    expect((await t.get("/auth/me", login.body.token)).body.user.name).toBe("Asha");
    expect((await t.post("/auth/login", { ...me, password: "wrong" })).status).toBe(401);
    expect((await t.post("/auth/login", { email: "nobody@test.dev", password: "wrong" })).status).toBe(401);
  });
  it("rejects bad sign-ups and ignores a chosen role", async () => {
    expect((await t.post("/auth/signup", { email: "x", password: "secret-pass", name: "X" })).status).toBe(400);
    expect((await t.post("/auth/signup", { email: "x@y.dev", password: "123", name: "X" })).status).toBe(400);
    expect((await t.post("/auth/signup", { email: { a: 1 }, password: [], name: 4 })).status).toBe(400);
    const res = await t.post("/auth/signup", { email: "sneaky@test.dev", password: "secret-pass", name: "S", role: "admin" });
    expect(res.body.user.role).toBe("fan");
    expect((await t.post("/matches/ll-cc/simulate", {}, res.body.token)).status).toBe(403);
  });
  it("needs a valid token to write", async () => {
    for (const path of ["predictions", "chat", "ask", "simulate"]) {
      expect((await t.post(`/matches/demo/${path}`, {})).status).toBe(401);
      expect((await t.post(`/matches/demo/${path}`, {}, "junk")).status).toBe(401);
    }
  });
  it("answers bad requests with JSON", async () => {
    expect((await t.get("/matches/nope/balls")).status).toBe(404);
    expect((await t.get("/matches/demo/balls?since=abc")).status).toBe(400);
    expect((await t.get("/nothing")).body.code).toBe("not_found");
    const res = await fetch(`http://localhost:${t.port}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: "{oops" });
    expect(res.status).toBe(400);
  });
});

describe("live feed", () => {
  it("replays every ball after a seq, and the balls add up to the scoreboard", async () => {
    const admin = await t.admin();
    await step("ll-cc", 40, admin);
    const { balls } = (await t.get("/matches/ll-cc/balls?since=0")).body as { balls: Ball[] };
    expect(balls.map((b) => b.seq)).toEqual(range(1, balls.length));
    expect((await t.get("/matches/ll-cc/balls?since=35")).body.balls[0].seq).toBe(36);
    expect((await t.get(`/matches/ll-cc/balls?since=${balls.length}`)).body.balls).toEqual([]);
    const match = (await t.get("/matches")).body.matches.find((m: any) => m.id === "ll-cc");
    expect(match.score).toEqual(scoreOf(currentInnings(foldBalls(MATCHES[1]!, balls))));
    expect(match.lastSeq).toBe(balls.length);
  });
  it("sends live balls, and replays missed ones in order first", async () => {
    const a = t.ws("demo", 0);
    await a.until(() => a.seqs().length >= 8);
    a.ws.close();
    const seen = a.seqs().at(-1)!;
    await new Promise((r) => setTimeout(r, 700));
    const b = t.ws("demo", seen);
    await b.until(() => b.seqs().length >= 14);
    b.ws.close();
    expect(a.seqs()).toEqual(range(1, seen));
    expect(b.seqs()).toEqual(range(seen + 1, seen + b.seqs().length));
    expect(b.messages.findIndex((m) => m.type === "ready")).toBeGreaterThan(5);
  });
  it("handles a missing, future or junk since", async () => {
    const live = t.ws("demo");
    await live.until(() => live.seqs().length >= 2);
    const hello = live.messages[0];
    expect(live.seqs()[0]).toBe(hello.lastSeq + 1);
    const future = t.ws("demo", 10_000_000);
    await future.until(() => future.seqs().length >= 2);
    live.ws.close();
    future.ws.close();
    await expect(new Promise((_, no) => t.ws("demo", "junk").ws.on("error", no))).rejects.toThrow("400");
    await expect(new Promise((_, no) => t.ws("nope", 0).ws.on("error", no))).rejects.toThrow("404");
  });
  it("only sends a match its own balls", async () => {
    const other = t.ws("ll-cc");
    const demo = t.ws("demo");
    await demo.until(() => demo.seqs().length >= 5);
    expect(other.seqs()).toEqual([]);
    other.ws.close();
    demo.ws.close();
  });
});

describe("predictions", () => {
  it("locks, blocks doubles, scores and ranks", async () => {
    const admin = await t.admin();
    const id = "kk-ll";
    const fans = await Promise.all([t.fan(), t.fan(), t.fan()]);
    const buckets: Bucket[] = ["0-5", "6-10", "11+"];
    const pick = (token: string, over: number, bucket: unknown, innings = 1) => t.post(`/matches/${id}/predictions`, { innings, over, bucket }, token);

    for (const [i, token] of fans.entries()) expect((await pick(token, 1, buckets[i])).status).toBe(201);
    const again = await pick(fans[0]!, 1, "11+");
    expect(again).toMatchObject({ status: 409, body: { code: "already_predicted" } });
    expect((await pick(fans[0]!, 2, "7")).status).toBe(400);
    expect((await pick(fans[0]!, 6, "0-5")).status).toBe(400);
    expect((await pick(fans[0]!, 1.5, "0-5")).status).toBe(400);
    expect((await pick(fans[0]!, 1, "0-5", 3)).status).toBe(400);

    // Ten at once: exactly one gets in.
    const burst = await Promise.all(Array.from({ length: 10 }, () => pick(fans[0]!, 2, "6-10")));
    expect(burst.filter((r) => r.status === 201)).toHaveLength(1);

    await step(id, 1, admin);
    const late = await t.fan();
    expect(await pick(late, 1, "0-5")).toMatchObject({ status: 409, body: { code: "over_locked" } });
    expect((await pick(late, 2, "0-5")).status).toBe(201);

    const balls = await toOverEnd(id, admin);
    const runs = balls.reduce((n, b) => n + b.runs, 0);
    expect(balls.at(-1)!.over).toBe(1);
    for (const [i, token] of fans.entries()) {
      const mine = (await t.get(`/matches/${id}/predictions`, token)).body.predictions.find((p: any) => p.over === 1);
      expect(mine).toMatchObject({ status: "scored", overRuns: runs, points: pointsFor(buckets[i]!, runs) });
    }
    const { leaderboard } = (await t.get(`/matches/${id}/leaderboard`)).body;
    expect(leaderboard[0]).toMatchObject({ rank: 1, points: 10, correct: 1 });
    expect(leaderboard.map((r: any) => r.points)).toEqual([...leaderboard.map((r: any) => r.points)].sort((a, b) => b - a));
    expect(buckets.map((b) => pointsFor(b, runs))[buckets.indexOf(bucketFor(runs))]).toBe(10);
  });
});

describe("chat", () => {
  it("reaches other fans, blocks abuse and limits the rate", async () => {
    const [a, b] = [await t.fan(), await t.fan()];
    const watcher = t.ws("demo");
    await watcher.until((m) => m.some((x) => x.type === "ready"));
    expect((await t.post("/matches/demo/chat", { text: "What a match!" }, a)).status).toBe(201);
    await watcher.until((m) => m.some((x) => x.type === "chat" && x.message.text === "What a match!"));

    expect((await t.post("/matches/demo/chat", { text: "you are a ch*tiya and an idiot" }, b)).status).toBe(422);
    t.llm.reply = (req) => ((req.input as any).message ? { allow: false, reason: "abuse" } : null);
    expect((await t.post("/matches/demo/chat", { text: "something only the model catches" }, b)).status).toBe(422);
    t.llm.reply = () => null;
    expect((await t.post("/matches/demo/chat", { text: "" }, b)).status).toBe(400);
    expect((await t.post("/matches/demo/chat", { text: "x".repeat(281) }, b)).status).toBe(400);
    const history = (await t.get("/matches/demo/chat")).body.messages.map((m: any) => m.text);
    expect(history).toEqual(["What a match!"]);
    const [first] = (await t.get("/matches/demo/chat")).body.messages;
    expect((await t.call("DELETE", `/matches/demo/chat/${first.id}`, undefined, b)).status).toBe(403);
    expect((await t.call("DELETE", `/matches/demo/chat/${first.id}`, undefined, a)).status).toBe(204);
    await watcher.until((m) => m.some((x) => x.type === "chat-removed" && x.id === first.id));
    watcher.ws.close();

    const c = await t.fan();
    const burst = await Promise.all(Array.from({ length: 8 }, (_, i) => t.post("/matches/demo/chat", { text: `hello ${i}` }, c)));
    expect(burst.filter((r) => r.status === 201)).toHaveLength(5);
    const limited = burst.find((r) => r.status === 429)!;
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});

describe("AI", () => {
  it("never holds up a ball, and gives every ball one line", async () => {
    t.llm.reply = async () => {
      await new Promise((r) => setTimeout(r, 600));
      return null;
    };
    const w = t.ws("demo");
    await w.until(() => w.seqs().length >= 12);
    const wanted = w.seqs()[0]!;
    await w.until((m) => m.some((x) => x.type === "commentary" && x.ballSeq === wanted));
    const ballAt = w.messages.findIndex((m) => m.type === "ball" && m.seq === wanted);
    const lineAt = w.messages.findIndex((m) => m.type === "commentary" && m.ballSeq === wanted);
    expect(lineAt).toBeGreaterThan(ballAt + 2);
    for (const b of w.messages.filter((m) => m.type === "ball")) expect(b.ts).toBeGreaterThan(Date.now() - 20_000);
    w.ws.close();
    t.llm.reply = () => null;
  });
  it("answers from stored balls and refuses the rest", async () => {
    const token = await t.fan();
    const balls: Ball[] = (await t.get("/matches/ll-cc/balls?since=0")).body.balls;
    const runs = new Map<string, number>();
    for (const b of balls) runs.set(b.batter, (runs.get(b.batter) ?? 0) + b.runsBat);
    const best = Math.max(...runs.values());
    const top = await t.post("/matches/ll-cc/ask", { question: "Who is the top scorer?" }, token);
    expect(top.body.answered).toBe(true);
    expect(top.body.answer).toContain(String(best));
    expect([...runs].some(([n, r]) => r === best && top.body.answer.includes(n))).toBe(true);
    for (const question of ["Who will win the match?", "How many runs did Virat Kohli score?", "What's the weather like?"]) {
      const res = await t.post("/matches/ll-cc/ask", { question }, token);
      expect(res.body).toMatchObject({ answered: false });
      expect(res.body.answer).not.toMatch(/\d/);
    }
    expect((await t.post("/matches/ll-cc/ask", {}, token)).status).toBe(400);
  });
  it("writes a summary with three highlights when an innings ends", async () => {
    const admin = await t.admin();
    let balls: Ball[] = [];
    while (!balls.at(-1)?.inningsEnd) {
      await step("kk-ll", 1, admin);
      balls = (await t.get("/matches/kk-ll/balls?since=0")).body.balls;
    }
    await expect.poll(async () => (await t.get("/matches/kk-ll")).body.summaries.length).toBe(1);
    const [s] = (await t.get("/matches/kk-ll")).body.summaries;
    expect(s.highlights).toHaveLength(3);
    expect(s.headline).toContain(`${balls.at(-1)!.score.runs}/${balls.at(-1)!.score.wickets}`);
  });
});

describe("simulator control", () => {
  it("starts and stops a match, but never the demo", async () => {
    const admin = await t.admin();
    expect((await t.post("/matches/demo/simulate", { action: "stop" }, admin)).status).toBe(409);
    expect((await t.post("/matches/ll-cc/simulate", { intervalMs: 200 }, admin)).body.match.status).toBe("live");
    const w = t.ws("ll-cc");
    await w.until(() => w.seqs().length >= 3);
    w.ws.close();
    await t.post("/matches/ll-cc/simulate", { action: "stop" }, admin);
    await new Promise((r) => setTimeout(r, 400));
    const at = (await t.get("/matches/ll-cc")).body.match.lastSeq;
    await new Promise((r) => setTimeout(r, 1300));
    expect((await t.get("/matches/ll-cc")).body.match.lastSeq).toBe(at);
  });
});
