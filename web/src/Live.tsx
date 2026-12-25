import { memo, useState } from "react";
import { currentInnings, plural, type OverLine } from "../../shared/scoring.ts";
import type { Ball, Commentary, InningsSummary } from "../../shared/types.ts";
import type { Snapshot } from "./feed.ts";
import { BallMark } from "./Scoreboard.tsx";
import { WicketAlerts } from "./WicketAlerts.tsx";

const SHOWN = 3;

export function Live({ snap, matchId }: { snap: Snapshot; matchId: string }) {
  const [all, setAll] = useState(false);
  const state = snap.state!;
  const overs = state.innings.flatMap((i) => i.overs.map((o) => ({ inn: i, o }))).reverse();
  const shown = all ? overs : overs.slice(0, SHOWN);
  const summary = (innings: number, round = snap.round) => snap.summaries.find((s) => s.innings === innings && s.round === round);
  const inn = currentInnings(state);
  const early = inn.innings === 1 && inn.overs.length <= 3;
  const lastGame = early ? summary(2, snap.round - 1) : undefined;

  if (!overs.length) {
    return (
      <div className="empty">
        <h3>No ball bowled yet</h3>
        <p>{state.setup.teams[0].name} will bat first. The feed starts with the first ball.</p>
      </div>
    );
  }
  return (
    <div className="feed">
      <WicketAlerts matchId={matchId} round={snap.round} />
      {early && snap.previous && !lastGame && <p className="note">Last game: {snap.previous.result}.</p>}
      {lastGame && <Summary s={lastGame} title="Last game" />}
      {shown.map(({ inn: i, o }) => (
        <div key={`${i.innings}-${o.over}`}>
          {o === i.overs.at(-1) && i.complete && summary(i.innings) && (
            <Summary s={summary(i.innings)!} title={i.innings === 1 ? "First innings" : "Match summary"} />
          )}
          <Over over={o} team={i.batting.short} commentary={snap.commentary} />
        </div>
      ))}
      {!all && overs.length > SHOWN && (
        <button className="more" onClick={() => setAll(true)}>Show all {overs.length} overs</button>
      )}
    </div>
  );
}

function Summary({ s, title }: { s: InningsSummary; title: string }) {
  return (
    <section className="summary" aria-label={title}>
      <p className="tag">{title}{s.source === "ai" && <AiTag />}</p>
      <h3>{s.headline}</h3>
      <ul>{s.highlights.map((h) => <li key={h}>{h}</li>)}</ul>
    </section>
  );
}

const AiTag = () => <span className="ai" title="Written by AI from the ball data">AI</span>;

function Over({ over, team, commentary }: { over: OverLine; team: string; commentary: ReadonlyMap<number, Commentary> }) {
  return (
    <section className="over">
      <h3>
        <span>Over {over.over}</span>
        <span className="muted">{team}, {over.bowler}</span>
        <b>{plural(over.runs, "run")}{over.wickets > 0 && `, ${plural(over.wickets, "wicket")}`}</b>
      </h3>
      <ol reversed>
        {[...over.balls].reverse().map((b) => <BallRow key={b.seq} ball={b} line={commentary.get(b.seq)} />)}
      </ol>
    </section>
  );
}

const BallRow = memo(({ ball, line }: { ball: Ball; line: Commentary | undefined }) => (
  <li className={`ball${ball.wicket ? " fell" : ""}`}>
    <BallMark ball={ball} />
    <div>
      <p className="who">
        <span className="no">{ball.over - 1}.{ball.ball}</span> {ball.bowler} to {ball.batter}
        {ball.freeHit && <span className="free">Free hit</span>}
      </p>
      {line && <p className="line">{line.text}{line.source === "ai" && <AiTag />}</p>}
    </div>
  </li>
));
