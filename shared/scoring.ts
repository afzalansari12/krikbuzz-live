import type { Ball, Bucket, MatchSetup, Outcome, OverSlot, Score, Team, Wicket } from "./types.ts";

/**
 * The whole match state is a fold over the stored balls. The server uses it to
 * run the simulator and answer questions, and the web client uses the same
 * code to draw the scorecard, so the two can't disagree.
 */
export interface BatterLine {
  name: string;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  out: (Wicket & { bowler: string }) | null;
}

export interface BowlerLine {
  name: string;
  legalBalls: number;
  runs: number;
  wickets: number;
  maidens: number;
  wides: number;
  noballs: number;
}

export interface OverLine {
  over: number;
  bowler: string;
  runs: number;
  wickets: number;
  complete: boolean;
  balls: Ball[];
}

export interface FallOfWicket {
  wicket: number;
  runs: number;
  overs: string;
  player: string;
}

export interface InningsState {
  innings: 1 | 2;
  batting: Team;
  bowling: Team;
  runs: number;
  wickets: number;
  legalBalls: number;
  extras: { wide: number; noball: number; bye: number; legbye: number; total: number };
  batters: BatterLine[];
  bowlers: BowlerLine[];
  overs: OverLine[];
  fow: FallOfWicket[];
  partnership: { runs: number; balls: number };
  striker: string;
  nonStriker: string;
  nextBatter: number;
  freeHit: boolean;
  complete: boolean;
}

export interface MatchState {
  setup: MatchSetup;
  innings: InningsState[];
  target: number | null;
  complete: boolean;
  result: string | null;
}

export const bucketFor = (runs: number): Bucket => (runs <= 5 ? "0-5" : runs <= 10 ? "6-10" : "11+");

const BUCKET_INDEX: Record<Bucket, number> = { "0-5": 0, "6-10": 1, "11+": 2 };

/** 10 for the right bucket, 3 for the one next to it, 0 otherwise. */
export function pointsFor(predicted: Bucket, overRuns: number): number {
  const distance = Math.abs(BUCKET_INDEX[predicted] - BUCKET_INDEX[bucketFor(overRuns)]);
  return distance === 0 ? 10 : distance === 1 ? 3 : 0;
}

export const formatOvers = (legalBalls: number): string => `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;

/** Runs per over, to two places. Three overs and four balls is 3.667 overs, not 3.4. */
export const rate = (runs: number, legalBalls: number): number =>
  legalBalls === 0 ? 0 : Math.round((runs * 600) / legalBalls) / 100;

export const isLegal = (o: Pick<Outcome, "extraType">): boolean => o.extraType !== "wide" && o.extraType !== "noball";

export function scoreOf(inn: InningsState): Score {
  return {
    runs: inn.runs,
    wickets: inn.wickets,
    overs: formatOvers(inn.legalBalls),
    legalBalls: inn.legalBalls,
    runRate: rate(inn.runs, inn.legalBalls),
  };
}

function newInnings(setup: MatchSetup, innings: 1 | 2): InningsState {
  const batting = setup.teams[innings - 1]!;
  const bowling = setup.teams[2 - innings]!;
  const first = batting.players[0]!;
  const second = batting.players[1]!;
  return {
    innings,
    batting,
    bowling,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    extras: { wide: 0, noball: 0, bye: 0, legbye: 0, total: 0 },
    batters: [newBatter(first), newBatter(second)],
    bowlers: [],
    overs: [],
    fow: [],
    partnership: { runs: 0, balls: 0 },
    striker: first,
    nonStriker: second,
    nextBatter: 2,
    freeHit: false,
    complete: false,
  };
}

const newBatter = (name: string): BatterLine => ({ name, runs: 0, balls: 0, fours: 0, sixes: 0, out: null });

export function newMatch(setup: MatchSetup): MatchState {
  return { setup, innings: [newInnings(setup, 1)], target: null, complete: false, result: null };
}

export function currentInnings(state: MatchState): InningsState {
  return state.innings[state.innings.length - 1]!;
}

/** The over the next ball belongs to, or null when the match is over. */
export function upcomingBall(state: MatchState): (OverSlot & { ball: number; startsOver: boolean }) | null {
  if (state.complete) return null;
  const inn = currentInnings(state);
  if (inn.complete) return { innings: 2, over: 1, ball: 1, startsOver: true };
  const last = inn.overs[inn.overs.length - 1];
  const startsOver = !last || last.complete;
  return {
    innings: inn.innings,
    over: Math.floor(inn.legalBalls / 6) + 1,
    ball: (inn.legalBalls % 6) + 1,
    startsOver,
  };
}

/** The next over that has not started, which is the one fans can predict. */
export function nextOpenOver(state: MatchState): OverSlot | null {
  const up = upcomingBall(state);
  if (!up) return null;
  if (up.startsOver) return { innings: up.innings, over: up.over };
  if (up.over < state.setup.oversPerInnings) return { innings: up.innings, over: up.over + 1 };
  return up.innings === 1 ? { innings: 2, over: 1 } : null;
}

/** Runs charged to the bowler: everything except byes and leg-byes. */
const bowlerRuns = (b: Outcome): number =>
  b.extraType === "bye" || b.extraType === "legbye" ? b.runsBat : b.runsBat + b.extras;

/** Applies one ball in place. */
export function applyBall(state: MatchState, b: Ball): void {
  if (currentInnings(state).innings < b.innings) state.innings.push(newInnings(state.setup, 2));
  const inn = currentInnings(state);
  const legal = isLegal(b);
  const total = b.runsBat + b.extras;

  let over = inn.overs[inn.overs.length - 1];
  if (!over || over.complete) {
    over = { over: b.over, bowler: b.bowler, runs: 0, wickets: 0, complete: false, balls: [] };
    inn.overs.push(over);
  }
  over.balls.push(b);
  over.runs += total;

  inn.runs += total;
  if (legal) inn.legalBalls++;
  if (b.extraType) {
    // On a no-ball only the one-run penalty is an extra. Runs off the bat are the batter's.
    inn.extras[b.extraType] += b.extras;
    inn.extras.total += b.extras;
  }

  const batter = inn.batters.find((x) => x.name === b.batter)!;
  batter.runs += b.runsBat;
  if (b.extraType !== "wide") batter.balls++;
  if (b.runsBat === 4) batter.fours++;
  if (b.runsBat === 6) batter.sixes++;

  let bowler = inn.bowlers.find((x) => x.name === b.bowler);
  if (!bowler) {
    bowler = { name: b.bowler, legalBalls: 0, runs: 0, wickets: 0, maidens: 0, wides: 0, noballs: 0 };
    inn.bowlers.push(bowler);
  }
  if (legal) bowler.legalBalls++;
  bowler.runs += bowlerRuns(b);
  if (b.extraType === "wide") bowler.wides++;
  if (b.extraType === "noball") bowler.noballs++;

  inn.partnership.runs += total;
  if (b.extraType !== "wide") inn.partnership.balls++;

  // Batters cross on odd runs. The penalty run of a wide or no-ball isn't run.
  const run = b.runsBat + b.extras - (legal ? 0 : 1);
  if (b.wicket) {
    inn.wickets++;
    over.wickets++;
    if (b.wicket.kind !== "runout") bowler.wickets++;
    batter.out = { ...b.wicket, bowler: b.bowler };
    inn.fow.push({ wicket: inn.wickets, runs: inn.runs, overs: formatOvers(inn.legalBalls), player: b.wicket.playerOut });
    // The simulator only gets the striker out: off the ball, or run out coming
    // back for a second. Either way the new batter takes strike.
    if (inn.wickets < 10) {
      const next = inn.batting.players[inn.nextBatter++]!;
      inn.batters.push(newBatter(next));
      inn.striker = next;
      inn.partnership = { runs: 0, balls: 0 };
    }
  } else if (run % 2 === 1) {
    [inn.striker, inn.nonStriker] = [inn.nonStriker, inn.striker];
  }

  // A no-ball gives a free hit, and a wide on a free hit keeps it alive.
  inn.freeHit = b.extraType === "noball" || (inn.freeHit && b.extraType === "wide");

  if (legal && inn.legalBalls % 6 === 0) {
    over.complete = true;
    if (over.balls.every((x) => bowlerRuns(x) === 0)) bowler.maidens++;
    [inn.striker, inn.nonStriker] = [inn.nonStriker, inn.striker];
  }

  const chased = state.target !== null && inn.runs >= state.target;
  if (inn.wickets === 10 || inn.legalBalls === state.setup.oversPerInnings * 6 || chased) {
    inn.complete = true;
    over.complete = true;
    if (inn.innings === 1) state.target = inn.runs + 1;
    else {
      state.complete = true;
      state.result = resultOf(state);
    }
  }
}

function resultOf(state: MatchState): string {
  const [a, b] = state.innings as [InningsState, InningsState];
  if (b.runs > a.runs) return `${b.batting.name} won by ${plural(10 - b.wickets, "wicket")}`;
  if (b.runs < a.runs) return `${a.batting.name} won by ${plural(a.runs - b.runs, "run")}`;
  return "Match tied";
}

export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

export function foldBalls(setup: MatchSetup, balls: Iterable<Ball>): MatchState {
  const state = newMatch(setup);
  for (const b of balls) applyBall(state, b);
  return state;
}

/** Turns an outcome into the full ball record that comes next in this match. */
export function buildBall(
  state: MatchState,
  bowler: string,
  outcome: Outcome,
  at: { seq: number; round: number; ts: number },
): Ball {
  const up = upcomingBall(state);
  if (!up) throw new Error("The match is over");
  const cur = currentInnings(state);
  const inn = cur.complete ? newInnings(state.setup, 2) : cur;
  const ball: Ball = {
    type: "ball",
    matchId: state.setup.id,
    ...at,
    innings: up.innings,
    over: up.over,
    ball: up.ball,
    legal: isLegal(outcome),
    freeHit: inn.freeHit,
    battingTeam: inn.batting.short,
    batter: inn.striker,
    nonStriker: inn.nonStriker,
    bowler,
    ...outcome,
    runs: outcome.runsBat + outcome.extras,
    score: { runs: 0, wickets: 0, overs: "0.0", legalBalls: 0, runRate: 0 },
    overEnd: false,
    inningsEnd: false,
    matchEnd: false,
  };
  // Work out the "after this ball" fields by applying it to a copy.
  const after = structuredClone(state);
  applyBall(after, ball);
  const afterInn = currentInnings(after);
  ball.score = scoreOf(afterInn);
  ball.overEnd = afterInn.overs[afterInn.overs.length - 1]!.complete;
  ball.inningsEnd = afterInn.complete;
  ball.matchEnd = after.complete;
  return ball;
}
