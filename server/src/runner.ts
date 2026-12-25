import type { MatchStatus } from "../../shared/types.ts";
import type { Db } from "./db.ts";
import type { LiveMatch } from "./matches.ts";
import type { Bowled, Scorer } from "./scorer.ts";

const WATCH_MS = 500;

/**
 * Runs on every server, but only the one holding a match's lease bowls it. If
 * that server dies, its lease runs out within seconds and another carries on
 * from the last stored ball.
 */
export class Runner {
  private readonly loops = new Map<string, NodeJS.Timeout | null>();
  private watcher: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly matches: ReadonlyMap<string, LiveMatch>,
    private readonly scorer: Scorer,
    private readonly onBowled: (match: LiveMatch, result: Bowled) => Promise<void>,
  ) {}

  start(): void {
    const watch = async () => {
      try {
        for (const row of await this.db.query<{ id: string; status: MatchStatus; interval_ms: number; last_seq: number }>("select id, status, interval_ms, last_seq from matches")) {
          const match = this.matches.get(row.id);
          if (!match) continue;
          match.status = row.status;
          // Normally the bus has brought the ball already. This is for when Redis is down.
          if (row.last_seq > match.lastSeq) await match.sync();
          if ((row.status === "live" || match.loops) && !this.loops.has(row.id)) this.run(match, row.interval_ms);
        }
      } catch (err) {
        console.error("[runner] could not read matches:", (err as Error).message);
      }
      if (!this.stopped) this.watcher = setTimeout(watch, WATCH_MS);
    };
    void watch();
  }

  private run(match: LiveMatch, intervalMs: number): void {
    const tick = async () => {
      const began = Date.now();
      let again = intervalMs;
      try {
        const result = await this.scorer.bowl(match, { lease: true });
        if (result) {
          await this.onBowled(match, result);
          again = result.intervalMs;
        } else {
          // Someone else is bowling, or the match has stopped. The watcher starts it again if need be.
          this.loops.delete(match.id);
          return;
        }
        if (result.ball.matchEnd && !match.loops) {
          this.loops.delete(match.id);
          return;
        }
      } catch (err) {
        console.error(`[runner] ${match.id}: ball not bowled, trying again:`, (err as Error).message);
        again = Math.min(intervalMs, 500);
      }
      // Aim for a steady beat rather than adding the time the ball took.
      if (!this.stopped) this.loops.set(match.id, setTimeout(tick, Math.max(0, again - (Date.now() - began))));
    };
    this.loops.set(match.id, null);
    void tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.watcher) clearTimeout(this.watcher);
    for (const t of this.loops.values()) if (t) clearTimeout(t);
    await this.scorer.releaseLeases();
  }
}
