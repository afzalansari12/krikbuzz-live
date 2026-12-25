import {
  applyBall, currentInnings, newMatch, nextOpenOver, scoreOf, type MatchState,
} from "../../shared/scoring.ts";
import type { Ball, Commentary, InningsSummary, MatchSetup, MatchStatus, MatchSummary, OverSlot } from "../../shared/types.ts";
import type { Db } from "./db.ts";
import { DEMO_ID } from "./teams.ts";

export interface MatchRow {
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
