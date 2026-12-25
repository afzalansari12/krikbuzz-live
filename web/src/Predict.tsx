import { useCallback, useEffect, useState } from "react";
import { currentInnings, plural } from "../../shared/scoring.ts";
import { BUCKETS, type Bucket, type Prediction } from "../../shared/types.ts";
import { api } from "./api.ts";
import type { Feed, Snapshot } from "./feed.ts";
import { useSession } from "./session.tsx";

export function usePredictions(feed: Feed, snap: Snapshot) {
  const { user, askToLogIn } = useSession();
  const [mine, setMine] = useState<Prediction[]>([]);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState<Bucket | null>(null);

  const load = useCallback(() => {
    if (user) api.predictions(feed.matchId).then((r) => setMine(r.predictions)).catch(() => {});
    else setMine([]);
  }, [user, feed]);
  useEffect(load, [load]);

  // Results are in once an over ends. The wait is random so fans don't all ask at the same instant.
  const settledSeq = snap.lastBall?.overEnd ? snap.lastBall.seq : 0;
  const waiting = mine.some((p) => p.status === "pending");
  useEffect(() => {
    if (!settledSeq || !waiting) return;
    const t = setTimeout(load, 200 + Math.random() * 1300);
    return () => clearTimeout(t);
  }, [settledSeq, waiting, load]);

  const next = snap.nextOver;
  const picked = next && mine.find((p) => p.round === next.round && p.innings === next.innings && p.over === next.over);
  const key = next && `${next.round}-${next.innings}-${next.over}`;
  useEffect(() => setError(""), [key]);

  async function pick(bucket: Bucket) {
    if (!next) return;
    if (!user) return askToLogIn("You need an account to predict overs and join the leaderboard.");
    setSaving(bucket);
    setError("");
    try {
      const { prediction } = await api.predict(feed.matchId, { innings: next.innings, over: next.over, bucket });
      setMine((m) => [prediction, ...m]);
      void feed.loadLeaderboard();
    } catch (err) {
      setError((err as Error).message);
      load();
    } finally {
      setSaving(null);
    }
  }
  return { mine, next, picked, pick, error, saving };
}
export type Predictions = ReturnType<typeof usePredictions>;

export function PredictCard({ p, snap }: { p: Predictions; snap: Snapshot }) {
  const { next, picked } = p;
  if (!next || !snap.state) return null;
  const inn = currentInnings(snap.state);
  const stale = snap.link === "offline" || snap.savedAt !== null;
  const same = next.round === snap.round && next.innings === inn.innings;
  const left = inn.complete ? 0 : 6 - (inn.legalBalls % 6);
  const title = next.round > snap.round ? "Over 1 of the next game" : same ? `Over ${next.over}` : "Over 1 of the next innings";
  const when = snap.status !== "live" || (same && inn.overs.at(-1)?.complete !== false) ? "Closes with the first ball of the over" : `Closes in ${plural(left, "ball")}`;
  const last = p.mine.find((x) => x.status === "scored");

  return (
    <section className="predict" aria-labelledby="predict-title">
      <div>
        <h3 id="predict-title">{title}: how many runs?</h3>
        <p className="muted">{when}</p>
      </div>
      <div className="buckets">
        {BUCKETS.map((b) => (
          <button key={b} aria-pressed={picked?.bucket === b} disabled={Boolean(picked) || p.saving !== null || stale} onClick={() => p.pick(b)}>
            {b}
          </button>
        ))}
      </div>
      {p.error ? <p className="error" role="alert">{p.error}</p>
        : picked ? <p className="hint">You picked {picked.bucket}. 10 points if it's right, 3 if it's one bucket away.</p>
        : last ? <p className="hint">Over {last.over} went for {last.overRuns}. You picked {last.bucket} and got {plural(last.points ?? 0, "point")}.</p>
        : <p className="hint">10 points for the right bucket, 3 for the one next to it.</p>}
    </section>
  );
}

export function PredictPanel({ p, snap }: { p: Predictions; snap: Snapshot }) {
  const { user } = useSession();
  return (
    <div>
      <PredictCard p={p} snap={snap} />
      {p.mine.length > 0 && (
        <section className="picks">
          <h3>Your picks this game</h3>
          <ul>
            {p.mine.map((x) => (
              <li key={`${x.round}-${x.innings}-${x.over}`}>
                <span>{x.round > snap.round ? "Next game, over" : `Innings ${x.innings}, over`} {x.over}</span>
                <span>{x.bucket}</span>
                <span className="muted">{x.status === "pending" ? "Waiting" : x.status === "void" ? "Not bowled" : `${x.overRuns} runs, +${x.points}`}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="ranks">
        <h3>Leaderboard</h3>
        {snap.leaderboard === null ? <p className="muted">Loading the leaderboard</p>
          : snap.leaderboard.length === 0 ? <p className="muted">Nobody has predicted an over yet. Pick a bucket above to go first.</p>
          : (
            <table>
              <thead><tr><th scope="col">Rank</th><th scope="col">Fan</th><th scope="col">Right</th><th scope="col">Points</th></tr></thead>
              <tbody>
                {snap.leaderboard.slice(0, 20).map((r) => (
                  <tr key={r.userId} className={r.userId === user?.id ? "me" : ""}>
                    <td>{r.rank}</td><th scope="row">{r.name}{r.userId === user?.id && " (you)"}</th><td>{r.correct} of {r.predictions}</td><td><b>{r.points}</b></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </section>
    </div>
  );
}
