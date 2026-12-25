import { currentInnings, upcomingBall, type InningsState, type MatchState } from "../../shared/scoring.ts";
import { DELIVERIES, ZONES, type Outcome } from "../../shared/types.ts";

export type Rng = () => number;

const pick = <T>(rng: Rng, items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;

function weighted<T>(rng: Rng, table: readonly (readonly [T, number])[]): T {
  let roll = rng() * table.reduce((sum, [, w]) => sum + w, 0);
  for (const [value, weight] of table) {
    roll -= weight;
    if (roll < 0) return value;
  }
  return table[table.length - 1]![0];
}

/**
 * Chooses who bowls the next ball. A bowler keeps the ball for the over, can't
 * bowl two in a row, and gets a fifth of the innings at most. Taking whoever
 * has bowled least means the innings can never run out of legal bowlers.
 */
export function chooseBowler(state: MatchState, rng: Rng): string {
  const cur = currentInnings(state);
  const startingSecond = cur.complete;
  const team = startingSecond ? state.setup.teams[0] : cur.bowling;
  const overs = startingSecond ? [] : cur.overs;
  const last = overs[overs.length - 1];
  if (last && !last.complete) return last.bowler;

  const max = Math.ceil(state.setup.oversPerInnings / 5);
  const bowled = (name: string) => overs.filter((o) => o.bowler === name).length;
  const free = team.bowlers.filter((n) => n !== last?.bowler && bowled(n) < max);
  const least = Math.min(...free.map(bowled));
  return pick(rng, free.filter((n) => bowled(n) === least));
}

/** Better batters come in first, and everyone hits harder at the death or behind the rate. */
function aggression(state: MatchState, inn: InningsState): number {
  const total = state.setup.oversPerInnings * 6;
  const left = total - inn.legalBalls;
  let level = inn.legalBalls / total > 0.75 ? 1.5 : inn.legalBalls / total < 0.3 ? 1.15 : 1;
  if (state.target !== null && left > 0) {
    const needed = ((state.target - inn.runs) * 6) / left;
    level *= needed > 10 ? 1.3 : needed < 6 ? 0.85 : 1;
  }
  return level;
}

/** Rolls one delivery. The state decides whether it's a free hit and who is on strike. */
export function rollOutcome(state: MatchState, bowler: string, rng: Rng): Outcome {
  const result = rollResult(state, bowler, rng);
  const hit = result.runsBat > 0 || result.wicket?.kind === "caught";
  // Commentary may only say what is in the ball data, so the data carries some colour.
  return { ...result, delivery: pick(rng, DELIVERIES), zone: hit ? pick(rng, ZONES) : null };
}

function rollResult(state: MatchState, bowler: string, rng: Rng): Omit<Outcome, "delivery" | "zone"> {
  const cur = currentInnings(state);
  const fresh = cur.complete;
  const inn = cur;
  const up = upcomingBall(state)!;
  const batting = fresh ? state.setup.teams[1] : inn.batting;
  const bowling = fresh ? state.setup.teams[0] : inn.bowling;
  const batter = fresh ? batting.players[0]! : inn.striker;
  const freeHit = !fresh && inn.freeHit;
  const attack = fresh ? 1.15 : aggression(state, inn);
  const tail = batting.players.indexOf(batter) >= 7;

  const runs = (): number =>
    weighted(rng, [
      [0, tail ? 48 : 34],
      [1, 38],
      [2, 8],
      [3, 0.6],
      [4, (tail ? 5 : 11.5) * attack],
      [6, (tail ? 2 : 5) * attack],
    ] as const);

  const kind = weighted(rng, [
    ["bat", 100],
    ["wide", 3.6],
    ["noball", 0.7],
    ["bye", 0.6],
    ["legbye", 1.6],
    ["wicket", (tail ? 9 : 4.6) * Math.sqrt(attack) * (up.over <= 1 ? 0.6 : 1)],
  ] as const);

  const plain = { wicket: null, extraType: null, extras: 0 };
  switch (kind) {
    case "bat":
      return { ...plain, runsBat: runs() };
    case "wide":
      return { ...plain, runsBat: 0, extraType: "wide", extras: weighted(rng, [[1, 90], [2, 5], [5, 5]] as const) };
    case "noball":
      return { ...plain, runsBat: runs(), extraType: "noball", extras: 1 };
    case "bye":
    case "legbye":
      return { ...plain, runsBat: 0, extraType: kind, extras: weighted(rng, [[1, 80], [2, 8], [4, 12]] as const) };
    case "wicket": {
      const how = freeHit
        ? "runout"
        : weighted(rng, [["caught", 58], ["bowled", 19], ["lbw", 11], ["runout", 7], ["stumped", 5]] as const);
      const others = bowling.players.filter((p) => p !== bowler && p !== bowling.keeper);
      const fielder =
        how === "caught" ? (rng() < 0.2 ? bowling.keeper : pick(rng, others))
        : how === "stumped" ? bowling.keeper
        : how === "runout" ? pick(rng, others)
        : null;
      // A run out here is always the striker coming back for a second, so one run counts.
      return { ...plain, runsBat: how === "runout" ? 1 : 0, wicket: { kind: how, playerOut: batter, fielder } };
    }
  }
}
