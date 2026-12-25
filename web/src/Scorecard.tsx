import { useState } from "react";
import { formatOvers, plural, rate, type BatterLine, type InningsState } from "../../shared/scoring.ts";
import type { Snapshot } from "./feed.ts";

function howOut(b: BatterLine, inn: InningsState): string {
  if (!b.out) return inn.complete || (b.name !== inn.striker && b.name !== inn.nonStriker) ? "not out" : "batting";
  const { kind, fielder, bowler } = b.out;
  switch (kind) {
    case "bowled": return `b ${bowler}`;
    case "caught": return `c ${fielder} b ${bowler}`;
    case "lbw": return `lbw b ${bowler}`;
    case "stumped": return `st ${fielder} b ${bowler}`;
    case "runout": return `run out (${fielder})`;
  }
}

export function Scorecard({ snap }: { snap: Snapshot }) {
  const state = snap.state!;
  const [chosen, choose] = useState<number | null>(null);
  const index = Math.min(chosen ?? state.innings.length - 1, state.innings.length - 1);
  const inn = state.innings[index]!;
  const yetToBat = inn.batting.players.filter((p) => !inn.batters.some((b) => b.name === p));
  const e = inn.extras;

  return (
    <div className="card">
      {state.innings.length > 1 && (
        <div className="switch" role="group" aria-label="Innings">
          {state.innings.map((i, n) => (
            <button key={i.innings} aria-pressed={n === index} onClick={() => choose(n)}>{i.batting.short} {i.runs}/{i.wickets}</button>
          ))}
        </div>
      )}
      <table>
        <caption className="sr">{inn.batting.name} batting</caption>
        <thead><tr><th scope="col">{inn.batting.name}</th><th scope="col"><abbr title="Runs">R</abbr></th><th scope="col"><abbr title="Balls">B</abbr></th><th scope="col"><abbr title="Fours">4s</abbr></th><th scope="col"><abbr title="Sixes">6s</abbr></th><th scope="col"><abbr title="Strike rate">SR</abbr></th></tr></thead>
        <tbody>
          {inn.batters.map((b) => (
            <tr key={b.name}>
              <th scope="row">{b.name}<small>{howOut(b, inn)}</small></th>
              <td><b>{b.runs}</b></td><td>{b.balls}</td><td>{b.fours}</td><td>{b.sixes}</td>
              <td>{b.balls ? ((b.runs * 100) / b.balls).toFixed(1) : "–"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="row"><span>Extras <span className="muted">(wides {e.wide}, no-balls {e.noball}, byes {e.bye}, leg-byes {e.legbye})</span></span><b>{e.total}</b></p>
      <p className="row"><span>Total <span className="muted">({formatOvers(inn.legalBalls)} overs, {rate(inn.runs, inn.legalBalls).toFixed(2)} an over)</span></span><b>{inn.runs}/{inn.wickets}</b></p>
      {yetToBat.length > 0 && <p className="line-list"><b>{inn.complete ? "Did not bat" : "Yet to bat"}</b> {yetToBat.join(", ")}</p>}
      {inn.fow.length > 0 && (
        <p className="line-list"><b>Fall of wickets</b> {inn.fow.map((f) => `${f.runs}/${f.wicket} ${f.player} (${f.overs})`).join(", ")}</p>
      )}
      {inn.bowlers.length > 0 && (
        <table>
          <caption className="sr">{inn.bowling.name} bowling</caption>
          <thead><tr><th scope="col">{inn.bowling.name}</th><th scope="col"><abbr title="Overs">O</abbr></th><th scope="col"><abbr title="Maidens">M</abbr></th><th scope="col"><abbr title="Runs">R</abbr></th><th scope="col"><abbr title="Wickets">W</abbr></th><th scope="col"><abbr title="Economy">Econ</abbr></th></tr></thead>
          <tbody>
            {inn.bowlers.map((b) => (
              <tr key={b.name}>
                <th scope="row">{b.name}{(b.wides > 0 || b.noballs > 0) && <small>{[b.wides && plural(b.wides, "wide"), b.noballs && plural(b.noballs, "no-ball")].filter(Boolean).join(", ")}</small>}</th>
                <td>{formatOvers(b.legalBalls)}</td><td>{b.maidens}</td><td>{b.runs}</td><td><b>{b.wickets}</b></td><td>{rate(b.runs, b.legalBalls).toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
