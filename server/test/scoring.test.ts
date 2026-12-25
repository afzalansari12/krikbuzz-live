import { describe, expect, it } from "vitest";
import {
  applyBall, buildBall, currentInnings, foldBalls, formatOvers, newMatch, nextOpenOver, pointsFor, rate, upcomingBall,
  type MatchState,
} from "../../shared/scoring.ts";
import type { Ball, Outcome } from "../../shared/types.ts";
import { chooseBowler, rollOutcome } from "../src/simulator.ts";
import { MATCHES } from "../src/teams.ts";

const setup = MATCHES[0]!;
const bat = (runsBat: number): Outcome => ({ runsBat, extras: 0, extraType: null, wicket: null, delivery: null, zone: null });
const extra = (extraType: Outcome["extraType"], extras: number, runsBat = 0): Outcome => ({ runsBat, extras, extraType, wicket: null, delivery: null, zone: null });

function bowl(state: MatchState, outcome: Outcome, seq = 1, bowler?: string): Ball {
  const b = buildBall(state, bowler ?? chooseBowler(state, () => 0), outcome, { seq, round: 1, ts: 0 });
  applyBall(state, b);
  return b;
}

/** A small seeded generator so a failing match can be replayed. */
function seeded(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("overs and run rate", () => {
  it("counts legal balls only", () => {
    const s = newMatch(setup);
    bowl(s, bat(1));
    bowl(s, extra("wide", 1));
    const b = bowl(s, extra("noball", 1, 4));
    expect(b.score).toMatchObject({ runs: 7, wickets: 0, overs: "0.1", legalBalls: 1 });
    expect(b.legal).toBe(false);
  });
  it("treats 3.4 overs as 22 balls", () => {
    expect(formatOvers(22)).toBe("3.4");
    expect(rate(33, 22)).toBe(9);
    expect(rate(0, 0)).toBe(0);
  });
});

describe("batters and bowlers", () => {
  it("rotates strike on odd runs and at the end of the over", () => {
    const s = newMatch(setup);
    const [a, b] = setup.teams[0].players as [string, string];
    bowl(s, bat(1));
    expect(currentInnings(s).striker).toBe(b);
    for (let i = 0; i < 5; i++) bowl(s, bat(0));
    expect(currentInnings(s).striker).toBe(a);
  });
  it("does not rotate on a plain wide, but does when they run one", () => {
    const s = newMatch(setup);
    const [a, b] = setup.teams[0].players as [string, string];
    bowl(s, extra("wide", 1));
    expect(currentInnings(s).striker).toBe(a);
    bowl(s, extra("wide", 2));
    expect(currentInnings(s).striker).toBe(b);
  });
  it("charges wides and no-balls to the bowler but not byes", () => {
    const s = newMatch(setup);
    bowl(s, extra("wide", 1));
    bowl(s, extra("noball", 1, 6));
    bowl(s, extra("bye", 4));
    bowl(s, extra("legbye", 1));
    const inn = currentInnings(s);
    expect(inn.bowlers[0]).toMatchObject({ runs: 8, wides: 1, noballs: 1, legalBalls: 2 });
    expect(inn.batters[0]).toMatchObject({ runs: 6, balls: 3, sixes: 1 });
    expect(inn.extras).toEqual({ wide: 1, noball: 1, bye: 4, legbye: 1, total: 7 });
  });
  it("does not credit a run out to the bowler", () => {
    const s = newMatch(setup);
    const out = setup.teams[0].players[0]!;
    bowl(s, { ...bat(1), wicket: { kind: "runout", playerOut: out, fielder: "x" } });
    const inn = currentInnings(s);
    expect(inn.bowlers[0]!.wickets).toBe(0);
    expect(inn.wickets).toBe(1);
    expect(inn.striker).toBe(setup.teams[0].players[2]);
  });
  it("counts a maiden", () => {
    const s = newMatch(setup);
    for (let i = 0; i < 6; i++) bowl(s, i === 2 ? extra("legbye", 1) : bat(0));
    expect(currentInnings(s).bowlers[0]!.maidens).toBe(1);
  });
});

describe("predictions", () => {
  it("scores 10, 3 and 0", () => {
    expect([5, 6, 10, 11].map((r) => pointsFor("6-10", r))).toEqual([3, 10, 10, 3]);
    expect(pointsFor("0-5", 11)).toBe(0);
    expect(pointsFor("11+", 0)).toBe(0);
  });
  it("closes an over with its first ball, even a wide", () => {
    const s = newMatch(setup);
    expect(nextOpenOver(s)).toEqual({ innings: 1, over: 1 });
    bowl(s, extra("wide", 1));
    expect(nextOpenOver(s)).toEqual({ innings: 1, over: 2 });
  });
});

describe("simulated matches", () => {
  it("stay inside the laws and agree with a plain recount", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const rng = seeded(seed);
      const s = newMatch(setup);
      const balls: Ball[] = [];
      while (upcomingBall(s)) {
        const bowler = chooseBowler(s, rng);
        const b = buildBall(s, bowler, rollOutcome(s, bowler, rng), { seq: balls.length + 1, round: 1, ts: 0 });
        applyBall(s, b);
        balls.push(b);
      }
      expect(foldBalls(setup, balls)).toEqual(s);
      expect(s.result).toBeTruthy();
      for (const inn of s.innings) {
        const mine = balls.filter((b) => b.innings === inn.innings);
        expect(inn.runs).toBe(mine.reduce((n, b) => n + b.runsBat + b.extras, 0));
        expect(inn.batters.reduce((n, x) => n + x.runs, 0) + inn.extras.total).toBe(inn.runs);
        expect(inn.legalBalls).toBe(mine.filter((b) => b.legal).length);
        expect(inn.bowlers.reduce((n, x) => n + x.legalBalls, 0)).toBe(inn.legalBalls);
        expect(mine.at(-1)!.score).toMatchObject({ runs: inn.runs, wickets: inn.wickets });
        expect(inn.wickets).toBeLessThanOrEqual(10);
        expect(inn.bowlers.every((x) => x.legalBalls <= 24)).toBe(true);
        inn.overs.forEach((o, i) => {
          if (i) expect(o.bowler).not.toBe(inn.overs[i - 1]!.bowler);
          expect(new Set(o.balls.map((b) => b.bowler)).size).toBe(1);
        });
        for (const b of mine) if (b.freeHit && b.wicket) expect(b.wicket.kind).toBe("runout");
      }
      if (s.innings[1]!.runs < s.target!) expect(s.innings[1]!.wickets === 10 || s.innings[1]!.legalBalls === 120).toBe(true);
    }
  });
});
