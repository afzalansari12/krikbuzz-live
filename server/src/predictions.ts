import { BUCKETS, type Bucket, type LeaderboardRow, type Prediction, type User } from "../../shared/types.ts";
import type { Db } from "./db.ts";
import { HttpError } from "./errors.ts";
import type { LiveMatch } from "./matches.ts";

export class Predictions {
  constructor(private readonly db: Db) {}

  async place(match: LiveMatch, user: User, body: Record<string, unknown>): Promise<Prediction> {
    const { innings, over, bucket } = body;
    if (innings !== 1 && innings !== 2) throw new HttpError(400, "invalid_innings", "innings must be 1 or 2.");
    if (!Number.isInteger(over) || (over as number) < 1 || (over as number) > match.setup.oversPerInnings) {
      throw new HttpError(400, "invalid_over", `over must be a whole number from 1 to ${match.setup.oversPerInnings}.`);
    }
    if (!BUCKETS.includes(bucket as Bucket)) throw new HttpError(400, "invalid_bucket", `bucket must be one of ${BUCKETS.join(", ")}.`);

    // The lock is checked by the insert itself, against the row that the first
    // ball of an over updates. "for share" makes the two wait for each other,
    // so a prediction can't land after the over has started. In the last over of
    // the demo, only over 1 of the next round is open.
    const [row] = await this.db.query(
      `insert into predictions (match_id, round, innings, over_no, user_id, bucket)
       select m.id, m.next_round, $2::int, $3::int, $4::text, $5::text from matches m
       where m.id = $1 and ((m.next_innings, m.next_over) = ($2::int, $3::int)
         or (m.next_round = m.round and (m.next_innings, m.next_over) < ($2::int, $3::int)))
       for share
       on conflict (match_id, user_id, round, innings, over_no) do nothing
       returning *`,
      [match.id, innings, over, user.id, bucket],
    );
    if (row) return toPrediction(row);

    const [existing] = await this.db.query(
      `select p.bucket from predictions p join matches m on m.id = p.match_id
       where p.match_id = $1 and p.user_id = $2 and p.innings = $3 and p.over_no = $4 and p.round in (m.round, m.next_round)`,
      [match.id, user.id, innings, over],
    );
    if (existing) throw new HttpError(409, "already_predicted", `You already picked ${existing.bucket} for that over.`);
    throw new HttpError(409, "over_locked", "That over has started, so predictions for it are closed.");
  }

  /** A fan's picks in the current round and the next. */
  async mine(match: LiveMatch, user: User): Promise<Prediction[]> {
    const rows = await this.db.query(
      "select * from predictions where match_id = $1 and user_id = $2 and round >= $3 order by round desc, innings desc, over_no desc",
      [match.id, user.id, match.round],
    );
    return rows.map(toPrediction);
  }

  /** Points across every round of the match, so a demo restart doesn't wipe the table. */
  async leaderboard(matchId: string, limit = 50): Promise<LeaderboardRow[]> {
    const rows = await this.db.query(
      `select rank() over (order by points desc)::int as rank, t.* from (
         select u.id as user_id, u.name, coalesce(sum(p.points), 0)::int as points,
           count(*) filter (where p.status <> 'void')::int as predictions,
           count(*) filter (where p.points = 10)::int as correct
         from predictions p join users u on u.id = p.user_id
         where p.match_id = $1 group by u.id, u.name) t
       order by points desc, correct desc, name limit $2`,
      [matchId, limit],
    );
    return rows.map((r) => ({
      rank: r.rank, userId: r.user_id, name: r.name, points: r.points, predictions: r.predictions, correct: r.correct,
    }));
  }
}

const toPrediction = (r: Record<string, any>): Prediction => ({
  round: r.round, innings: r.innings, over: r.over_no, bucket: r.bucket, status: r.status, overRuns: r.over_runs, points: r.points,
});
