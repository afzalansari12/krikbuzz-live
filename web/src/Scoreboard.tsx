import { memo } from "react";
import { currentInnings, formatOvers, plural, rate, scoreOf } from "../../shared/scoring.ts";
import type { Ball } from "../../shared/types.ts";
import type { Snapshot } from "./feed.ts";

/** Digits on tin plates, like the hand-worked board at a local ground. A plate turns when its digit changes. */
function Plates({ value, label }: { value: number; label: string }) {
  return (
    <span className="plates">
      <span className="sr">{`${value} ${label}`}</span>
      {String(value).split("").map((d, i, all) => (
        <span className="plate" aria-hidden="true" key={all.length - i}>
          <b key={d}>{d}</b>
        </span>
      ))}
    </span>
  );
}

export function mark(b: Ball): { text: string; kind: string; label: string } {
  if (b.wicket) return { text: "W", kind: "wicket", label: "wicket" };
  if (b.extraType === "wide") return { text: b.extras > 1 ? `${b.extras}wd` : "wd", kind: "extra", label: plural(b.extras, "wide") };
  if (b.extraType === "noball") return { text: b.runsBat ? `${b.runsBat}nb` : "nb", kind: b.runsBat === 6 ? "six" : b.runsBat === 4 ? "four" : "extra", label: `no-ball, ${plural(b.runsBat, "run")} off the bat` };
  if (b.extraType) return { text: `${b.extras}${b.extraType === "bye" ? "b" : "lb"}`, kind: "extra", label: plural(b.extras, b.extraType === "bye" ? "bye" : "leg-bye") };
  if (b.runsBat === 0) return { text: "•", kind: "dot", label: "no run" };
  return { text: String(b.runsBat), kind: b.runsBat === 4 ? "four" : b.runsBat === 6 ? "six" : "run", label: b.runsBat === 6 ? "six" : b.runsBat === 4 ? "four" : plural(b.runsBat, "run") };
}

export const BallMark = memo(({ ball }: { ball: Ball }) => {
  const m = mark(ball);
  return <span className={`mark ${m.kind}`}><span aria-hidden="true">{m.text}</span><span className="sr">{m.label}</span></span>;
});

export function Scoreboard({ snap }: { snap: Snapshot }) {
  const state = snap.state!;
  const setup = state.setup;
  const inn = currentInnings(state);
  const score = scoreOf(inn);
  const over = inn.overs.at(-1);
  const bowler = over && inn.bowlers.find((b) => b.name === over.bowler);
  const started = state.innings[0]!.overs.length > 0;
  const total = setup.oversPerInnings * 6;
  const need = state.target === null ? null : state.target - (state.innings[1]?.runs ?? 0);
  const left = total - (state.innings[1]?.legalBalls ?? 0);
  const batting = inn.batters.filter((b) => !b.out && (b.name === inn.striker || b.name === inn.nonStriker));

  return (
    <section className="board" aria-label="Scoreboard">
      <div className="board-top">
        <h2>{inn.batting.name}</h2>
        <p>
          {inn.innings === 2 && <>{setup.teams[0].short} {state.innings[0]!.runs}/{state.innings[0]!.wickets}</>}
          {inn.innings === 1 && <>v {inn.bowling.name}</>}
        </p>
      </div>
      <div className="board-main">
        <div className="total">
          <Plates value={score.runs} label="runs" />
          <span className="slash" aria-hidden="true">/</span>
          <Plates value={score.wickets} label="wickets" />
        </div>
        <dl>
          <div><dt>Overs</dt><dd>{score.overs}</dd></div>
          <div><dt>Run rate</dt><dd>{score.runRate.toFixed(2)}</dd></div>
        </dl>
      </div>
      <p className="situation">
        {!started ? `${setup.oversPerInnings} overs a side at ${setup.venue}`
          : state.result ? state.result
          : need === null ? `${setup.oversPerInnings} overs a side at ${setup.venue}`
          : `${setup.teams[1].short} need ${plural(need, "run")} from ${plural(left, "ball")}, at ${rate(need, left).toFixed(2)} an over`}
      </p>
      {started && !inn.complete && (
        <div className="players">
          <ul>
            {batting.map((b) => (
              <li key={b.name} className={b.name === inn.striker ? "striker" : ""}>
                <span>{b.name}{b.name === inn.striker && <span className="sr"> (on strike)</span>}</span>
                <span><b>{b.runs}</b> ({b.balls})</span>
              </li>
            ))}
          </ul>
          {bowler && <p><span>{bowler.name}</span><span><b>{bowler.wickets}/{bowler.runs}</b> ({formatOvers(bowler.legalBalls)})</span></p>}
        </div>
      )}
      {over && (
        <div className="this-over">
          <span>{over.complete ? `Over ${over.over}` : "This over"}</span>
          <ol>{over.balls.map((b) => <li key={b.seq}><BallMark ball={b} /></li>)}</ol>
          <b>{plural(over.runs, "run")}</b>
        </div>
      )}
    </section>
  );
}
