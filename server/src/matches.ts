import {
  applyBall, buildBall, currentInnings, foldBalls, newMatch, nextOpenOver, pointsFor, scoreOf, type MatchState,
} from "../../shared/scoring.ts";
import type { Ball, Commentary, InningsSummary, MatchSetup, MatchStatus, MatchSummary, OverSlot } from "../../shared/types.ts";
import type { Db, Queryable } from "./db.ts";
import { chooseBowler, rollOutcome } from "./simulator.ts";
import { DEMO_ID, MATCHES } from "./teams.ts";

interface MatchRow {
  id: string;
  status: MatchStatus;
  round: number;
  last_seq: number;
  round_start_seq: number;
  interval_ms: number;
  next_round: number | null;
  next_innings: 1 | 2 | null;
  next_over: number | null;
  sim_owner: string | null;
  sim_until: string | number;
}

/**
 * This server's copy of one match: the replayable balls and the state they
 * fold into. Every ball goes through ingest(), which keeps the list free of
 * gaps by reading from the database whatever pub/sub dropped.
 */
export class LiveMatch {
  balls: Ball[] = [];
  /** The same balls as JSON, so replaying to many fans costs no serialising. */
  frames: string[] = [];
  readonly commentary = new Map<number, Commentary>();
  readonly summaries = new Map<string, InningsSummary>();
  state: MatchState;
  round = 1;
  status: MatchStatus = "scheduled";
  lastSeq = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly setup: MatchSetup,
    private readonly db: Db,
    private readonly retainRounds: number,
    private readonly onBall: (match: LiveMatch, ball: Ball, frame: string) => void,
  ) {
    this.state = newMatch(setup);
  }

  get id(): string {
    return this.setup.id;
  }
  get loops(): boolean {
    return this.id === DEMO_ID;
  }
  get oldestSeq(): number {
    return this.balls[0]?.seq ?? this.lastSeq + 1;
  }
  get roundStartSeq(): number {
    return this.balls.findLast((b) => b.round !== this.round)?.seq ?? this.oldestSeq - 1;
  }

  async load(): Promise<void> {
    const [row] = await this.db.query<MatchRow>("select * from matches where id = $1", [this.id]);
    this.status = row!.status;
    this.round = row!.round;
    // Everything up to the first kept ball may have been deleted, so start counting from there.
    const [first] = await this.db.query<{ seq: number | null }>("select min(seq) as seq from balls where match_id = $1", [this.id]);
    this.lastSeq = first?.seq == null ? row!.last_seq : first.seq - 1;
    await this.catchUp(false);
    for (const c of await this.db.query("select ball_seq, text, source from commentary where match_id = $1", [this.id])) {
      this.commentary.set(c.ball_seq, { ballSeq: c.ball_seq, text: c.text, source: c.source });
    }
    for (const s of await this.db.query("select * from innings_summaries where match_id = $1 and round >= $2", [this.id, this.round - 1])) {
      this.addSummary({ round: s.round, innings: s.innings, headline: s.headline, highlights: s.highlights, source: s.source });
    }
  }

  ballsAfter(seq: number): Ball[] {
    return this.balls.slice(this.indexAfter(seq));
  }
  framesAfter(seq: number, max: number): string[] {
    const from = this.indexAfter(seq);
    return this.frames.slice(from, from + max);
  }
  private indexAfter(seq: number): number {
    return Math.max(0, seq + 1 - this.oldestSeq);
  }

  addSummary(s: InningsSummary): void {
    this.summaries.set(`${s.round}:${s.innings}`, s);
  }

  /** Takes in a ball from any server. Repeats are ignored and gaps are filled first. */
  ingest(ball: Ball): Promise<void> {
    const work = this.queue.then(async () => {
      if (ball.seq <= this.lastSeq) return;
      if (ball.seq > this.lastSeq + 1) await this.catchUp(true);
      if (ball.seq === this.lastSeq + 1) this.append(ball, true);
    });
    this.queue = work.catch((err: Error) => console.error(`[${this.id}] could not take in ball ${ball.seq}:`, err.message));
    return work;
  }

  /** Reads any balls this server hasn't been told about. */
  sync(): Promise<void> {
    const work = this.queue.then(() => this.catchUp(true));
    this.queue = work.catch(() => {});
    return work;
  }

  private async catchUp(announce: boolean): Promise<void> {
    const rows = await this.db.query<{ body: Ball }>("select body from balls where match_id = $1 and seq > $2 order by seq", [this.id, this.lastSeq]);
    for (const { body } of rows) this.append(body, announce);
  }

  private append(ball: Ball, announce: boolean): void {
    if (ball.round !== this.round || !this.balls.length) this.startRound(ball.round);
    applyBall(this.state, ball);
    this.lastSeq = ball.seq;
    if (ball.matchEnd) this.status = "completed";
    else if (this.status === "completed") this.status = "live";
    const frame = JSON.stringify(ball);
    this.balls.push(ball);
    this.frames.push(frame);
    if (announce) this.onBall(this, ball, frame);
  }

  private startRound(round: number): void {
    this.round = round;
    this.state = newMatch(this.setup);
    const drop = this.balls.findIndex((b) => b.round > round - 1 - this.retainRounds);
    if (drop > 0) {
      for (const b of this.balls.splice(0, drop)) this.commentary.delete(b.seq);
      this.frames.splice(0, drop);
    }
    for (const [key, s] of this.summaries) if (s.round < round - 1) this.summaries.delete(key);
  }

  /** The next over fans can predict, and the round it belongs to. */
  nextOver(): (OverSlot & { round: number }) | null {
    const open = nextOpenOver(this.state);
    if (open) return { round: this.round, ...open };
    return this.loops ? { round: this.round + 1, innings: 1, over: 1 } : null;
  }

  summary(): MatchSummary {
    const inn = currentInnings(this.state);
    return {
      ...this.setup,
      status: this.status,
      round: this.round,
      lastSeq: this.lastSeq,
      roundStartSeq: this.roundStartSeq,
      innings: inn.innings,
      battingTeam: inn.batting.short,
      score: scoreOf(inn),
      target: this.state.target,
      result: this.state.result,
      nextOver: this.nextOver(),
    };
  }
}

export interface Bowled {
  ball: Ball;
  /** True when predictions were settled by this ball. */
  settled: boolean;
  /** The match just after this ball. */
  state: MatchState;
  intervalMs: number;
}

/** Bowls balls. Everything one ball changes is saved in one transaction. */
export class Scorer {
  constructor(
    private readonly db: Db,
    private readonly serverId: string,
    private readonly retainRounds: number,
    private readonly rng: () => number = Math.random,
  ) {}

  async seed(intervalMs: number): Promise<void> {
    for (const m of MATCHES) {
      await this.db.query("insert into matches (id, interval_ms) values ($1, $2) on conflict (id) do nothing", [m.id, intervalMs]);
    }
    await this.db.query("update matches set status = 'live', interval_ms = $2 where id = $1", [DEMO_ID, intervalMs]);
  }

  /**
   * Bowls the next ball, or returns null when it isn't this server's job. The
   * row lock means two servers can never give two balls the same seq, even if
   * both think they hold the lease.
   */
  async bowl(match: LiveMatch, opts: { lease: boolean }): Promise<Bowled | null> {
    return this.db.tx(async (q) => {
      const [row] = await q.query<MatchRow>("select * from matches where id = $1 for update", [match.id]);
      const now = Date.now();
      if (!row) return null;
      if (opts.lease) {
        if (row.status !== "live" && !match.loops) return null;
        if (row.sim_owner !== this.serverId && Number(row.sim_until) > now) return null;
      }

      let { round, round_start_seq: roundStart } = row;
      let state = row.last_seq === match.lastSeq && row.round === match.round && match.balls.length ? match.state : await this.rebuild(q, match, round);
      if (state.complete) {
        round++;
        roundStart = row.last_seq;
        state = newMatch(match.setup);
        await this.prune(q, match.id, round);
      }

      const bowler = chooseBowler(state, this.rng);
      const ball = buildBall(state, bowler, rollOutcome(state, bowler, this.rng), { seq: row.last_seq + 1, round, ts: now });
      await q.query(
        `insert into balls (match_id, seq, round, innings, over_no, ball_no, legal, batter, bowler, runs_bat, extras, extra_type, wicket_kind, body, ts)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [match.id, ball.seq, round, ball.innings, ball.over, ball.ball, ball.legal, ball.batter, bowler, ball.runsBat, ball.extras,
          ball.extraType, ball.wicket?.kind ?? null, JSON.stringify(ball), now],
      );

      const after = structuredClone(state);
      applyBall(after, ball);
      const settled = ball.overEnd && (await this.settle(q, after, ball));

      // An admin stepping through a stopped match must not set it running.
      const status = ball.matchEnd ? "completed" : row.status === "live" || opts.lease ? "live" : "scheduled";
      const open = nextOpenOver(after);
      const next = open ? [round, open.innings, open.over] : match.loops ? [round + 1, 1, 1] : [null, null, null];
      await q.query(
        `update matches set last_seq = $2, round = $3, round_start_seq = $4, status = $5,
           next_round = $6, next_innings = $7, next_over = $8 where id = $1`,
        [match.id, ball.seq, round, roundStart, status, ...next],
      );
      if (opts.lease) {
        const until = now + Math.max(row.interval_ms * 2, 5000);
        await q.query("update matches set sim_owner = $2, sim_until = $3 where id = $1", [match.id, this.serverId, until]);
      }
      return { ball, settled, state: after, intervalMs: row.interval_ms };
    });
  }

  private async rebuild(q: Queryable, match: LiveMatch, round: number): Promise<MatchState> {
    const rows = await q.query<{ body: Ball }>("select body from balls where match_id = $1 and round = $2 order by seq", [match.id, round]);
    return foldBalls(match.setup, rows.map((r) => r.body));
  }

  /** Scores the over that just ended, and voids predictions for overs that will never be bowled. */
  private async settle(q: Queryable, after: MatchState, ball: Ball): Promise<boolean> {
    const runs = currentInnings(after).overs.at(-1)!.runs;
    const scored = await q.query(
      `update predictions set status = 'scored', over_runs = $5,
         points = case bucket when '0-5' then $6::int when '6-10' then $7::int else $8::int end
       where match_id = $1 and round = $2 and innings = $3 and over_no = $4 and status = 'pending' returning id`,
      [ball.matchId, ball.round, ball.innings, ball.over, runs, pointsFor("0-5", runs), pointsFor("6-10", runs), pointsFor("11+", runs)],
    );
    if (ball.inningsEnd) {
      await q.query(
        `update predictions set status = 'void', points = 0
         where match_id = $1 and round = $2 and innings = $3 and over_no > $4 and status = 'pending'`,
        [ball.matchId, ball.round, ball.innings, ball.over],
      );
    }
    return scored.length > 0;
  }

  private async prune(q: Queryable, matchId: string, round: number): Promise<void> {
    await q.query("delete from balls where match_id = $1 and round <= $2", [matchId, round - 1 - this.retainRounds]);
    await q.query("delete from innings_summaries where match_id = $1 and round <= $2", [matchId, round - 1 - this.retainRounds]);
  }

  async setRunning(matchId: string, running: boolean, intervalMs?: number): Promise<void> {
    await this.db.query("update matches set status = $2, interval_ms = coalesce($3, interval_ms), sim_until = 0 where id = $1", [
      matchId, running ? "live" : "scheduled", intervalMs ?? null,
    ]);
  }

  /** Lets another server take over at once when this one shuts down. */
  async releaseLeases(): Promise<void> {
    await this.db.query("update matches set sim_until = 0 where sim_owner = $1", [this.serverId]);
  }
}
