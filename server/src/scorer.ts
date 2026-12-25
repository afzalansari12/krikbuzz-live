import { applyBall, buildBall, currentInnings, newMatch, nextOpenOver, pointsFor, type MatchState } from "../../shared/scoring.ts";
import type { Ball } from "../../shared/types.ts";
import type { Db } from "./db.ts";
import type { LiveMatch, MatchRow } from "./matches.ts";
import { chooseBowler, rollOutcome } from "./simulator.ts";
import { DEMO_ID, MATCHES } from "./teams.ts";

export interface Bowled {
  ball: Ball;
  /** True when predictions were settled by this ball. */
  settled: boolean;
  /** The match just after this ball. */
  state: MatchState;
  intervalMs: number;
}

/** Collects the values of a query and hands out their placeholders, each with its type. */
class Params {
  readonly values: unknown[] = [];
  add(value: unknown, type: "int" | "bigint" | "text" | "boolean" | "jsonb"): string {
    this.values.push(value);
    return `$${this.values.length}::${type}`;
  }
}

/**
 * Scores the predictions for an over that has just ended, and voids those for
 * overs that will never be bowled because the innings is over.
 */
function settleSql(p: Params, ball: Ball, runs: number, from: string): string {
  const over = p.add(ball.over, "int");
  const points = (bucket: Parameters<typeof pointsFor>[0]) => p.add(pointsFor(bucket, runs), "int");
  return `update predictions
    set status = case when over_no = ${over} then 'scored' else 'void' end,
      over_runs = case when over_no = ${over} then ${p.add(runs, "int")} end,
      points = case when over_no <> ${over} then 0
        when bucket = '0-5' then ${points("0-5")} when bucket = '6-10' then ${points("6-10")} else ${points("11+")} end
    from ${from} m
    where match_id = m.id and m.id = ${p.add(ball.matchId, "text")} and predictions.status = 'pending'
      and predictions.round = ${p.add(ball.round, "int")} and innings = ${p.add(ball.innings, "int")}
      and ((over_no = ${over} and ${p.add(ball.overEnd, "boolean")}) or (over_no > ${over} and ${p.add(ball.inningsEnd, "boolean")}))
    returning predictions.id`;
}

/** Bowls balls. */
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

  /** Bowls the next ball, or returns null when it isn't this server's job. */
  async bowl(match: LiveMatch, opts: { lease: boolean }): Promise<Bowled | null> {
    const done = await this.tryBowl(match, opts.lease);
    if (done) return done;
    const [row] = await this.db.query<MatchRow>("select * from matches where id = $1", [match.id]);
    if (!row) return null;
    if (opts.lease) {
      if (row.status !== "live" && !match.loops) return null;
      if (row.sim_owner !== this.serverId && Number(row.sim_until) > Date.now()) return null;
    }
    // It is our job, but another server has bowled since we last looked.
    await match.sync();
    return this.tryBowl(match, opts.lease);
  }

  /**
   * Everything a ball changes is one SQL statement. So all of it is saved or
   * none of it, and fans wait for a single trip to the database, however far
   * away it is. The statement does nothing unless the match is still where this
   * server thinks it is, so two servers can never add the same ball.
   */
  private async tryBowl(match: LiveMatch, lease: boolean): Promise<Bowled | null> {
    const fresh = match.state.complete;
    const round = match.round + (fresh ? 1 : 0);
    const state = fresh ? newMatch(match.setup) : match.state;
    const now = Date.now();
    const bowler = chooseBowler(state, this.rng);
    const ball = buildBall(state, bowler, rollOutcome(state, bowler, this.rng), { seq: match.lastSeq + 1, round, ts: now });
    const after = structuredClone(state);
    applyBall(after, ball);
    const over = currentInnings(after).overs.at(-1)!;
    const open = nextOpenOver(after);
    const next = open ? { round, ...open } : match.loops ? { round: round + 1, innings: 1, over: 1 } : null;

    const p = new Params();
    const id = p.add(match.id, "text");
    const seq = p.add(ball.seq, "int");
    const roundNo = p.add(round, "int");
    const ts = p.add(now, "bigint");
    const byLease = p.add(lease, "boolean");
    const server = p.add(this.serverId, "text");
    const sql = `
      with m as (
        update matches set last_seq = ${seq}, round = ${roundNo},
          next_round = ${p.add(next?.round ?? null, "int")}, next_innings = ${p.add(next?.innings ?? null, "int")}, next_over = ${p.add(next?.over ?? null, "int")},
          round_start_seq = case when ${p.add(fresh, "boolean")} then ${seq} - 1 else round_start_seq end,
          -- An admin stepping through a stopped match must not set it running.
          status = case when ${p.add(ball.matchEnd, "boolean")} then 'completed' when ${byLease} or status = 'live' then 'live' else 'scheduled' end,
          sim_owner = case when ${byLease} then ${server} else sim_owner end,
          sim_until = case when ${byLease} then ${ts} + greatest(interval_ms * 2, 5000) else sim_until end
        where id = ${id} and last_seq = ${seq} - 1 and round = ${p.add(match.round, "int")}
          and (not ${byLease} or ((status = 'live' or ${p.add(match.loops, "boolean")}) and (sim_owner = ${server} or sim_until <= ${ts})))
        returning id, interval_ms
      ), saved as (
        insert into balls (match_id, seq, round, innings, over_no, ball_no, legal, batter, bowler, runs_bat, extras, extra_type, wicket_kind, body, ts)
        select m.id, ${seq}, ${roundNo}, ${p.add(ball.innings, "int")}, ${p.add(ball.over, "int")}, ${p.add(ball.ball, "int")},
          ${p.add(ball.legal, "boolean")}, ${p.add(ball.batter, "text")}, ${p.add(bowler, "text")}, ${p.add(ball.runsBat, "int")}, ${p.add(ball.extras, "int")},
          ${p.add(ball.extraType, "text")}, ${p.add(ball.wicket?.kind ?? null, "text")}, ${p.add(JSON.stringify(ball), "jsonb")}, ${ts}
        from m
      ), settled as (
        ${settleSql(p, ball, over.runs, "m")}
      )
      select interval_ms, (select count(*)::int from settled) as settled from m`;
    const [done] = await this.db.query<{ interval_ms: number; settled: number }>(sql, p.values);
    if (!done) return null;

    // In an over of a single ball, a prediction saved at the same moment is too
    // new for that statement to see. Look once more, so it isn't left open.
    if (ball.overEnd && over.balls.length === 1) {
      const again = new Params();
      const settle = settleSql(again, ball, over.runs, "matches");
      await this.db.query(settle, again.values);
    }
    if (fresh) await this.prune(match.id, round).catch((err: Error) => console.error("[prune]", err.message));
    return { ball, settled: done.settled > 0, state: after, intervalMs: done.interval_ms };
  }

  private async prune(matchId: string, round: number): Promise<void> {
    const oldest = round - this.retainRounds;
    await this.db.query("delete from balls where match_id = $1 and round < $2", [matchId, oldest]);
    await this.db.query("delete from innings_summaries where match_id = $1 and round < $2", [matchId, oldest]);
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
