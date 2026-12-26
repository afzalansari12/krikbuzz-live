import { currentInnings, formatOvers, type InningsState, type MatchState } from "../../../shared/scoring.ts";
import { DELIVERIES, ZONES, type Ball, type MatchSetup } from "../../../shared/types.ts";

const WORDS = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen",
  "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty",
];
const TENS: Record<string, string> = { thirty: "30", forty: "40", fifty: "50", sixty: "60", seventy: "70", eighty: "80", ninety: "90", hundred: "100" };
// Words that claim a number without writing one.
const CLAIMS: Record<string, string> = {
  duck: "0", century: "100", "half-century": "50", ton: "100", double: "2", triple: "3", twice: "2", thrice: "3", "hat-trick": "3",
};

/** Every number a text states, in digits or words. "One" is left out: it is mostly not a number. */
export function numbersIn(text: string): string[] {
  const digits = text.match(/\d+(?:\.\d+)?/g) ?? [];
  const words = (text.toLowerCase().match(/[a-z]+(?:-[a-z]+)*/g) ?? []).flatMap((w) => {
    if (CLAIMS[w]) return [CLAIMS[w]];
    return w.split("-").flatMap((part) => {
      const n = WORDS.indexOf(part);
      return n > 1 || n === 0 ? [String(n)] : TENS[part] ? [TENS[part]] : [];
    });
  });
  return [...digits.map((d) => String(Number(d))), ...words];
}

const collectNumbers = (facts: unknown): Set<string> => new Set(numbersIn(JSON.stringify(facts)));

const has = (text: string, phrase: string): boolean => new RegExp(`\\b${phrase.replace(/[-]/g, "[- ]")}\\b`, "i").test(text);

/** True when the text names no number and no player that its facts don't hold. */
export function isGrounded(text: string, facts: unknown, setup: MatchSetup): boolean {
  const allowed = collectNumbers(facts);
  if (!numbersIn(text).every((n) => allowed.has(n))) return false;
  const known = JSON.stringify(facts);
  const names = setup.teams.flatMap((t) => [...t.players, t.name]).flatMap((n) => n.split(" "));
  return names.every((part) => !has(text, part) || has(known, part));
}

export interface BallFacts {
  seq: number;
  over: string;
  batter: string;
  bowler: string;
  result: string;
  delivery: string | null;
  zone: string | null;
  dismissal?: { how: string; fielder: string | null };
  freeHit?: true;
  teamScore: string;
  batterScore: string;
  target?: number;
  runsNeeded?: number;
}

const HOW = { bowled: "bowled", caught: "caught", lbw: "lbw", stumped: "stumped", runout: "run out" } as const;

export function resultText(b: Ball): string {
  const runs = (n: number) => `${n} run${n === 1 ? "" : "s"}`;
  if (b.wicket) return b.wicket.kind === "runout" ? `WICKET, run out, ${runs(b.runs)} completed` : `WICKET, ${HOW[b.wicket.kind]}`;
  switch (b.extraType) {
    case "wide": return b.extras === 1 ? "wide" : `wide, ${runs(b.extras)}`;
    case "noball": return b.runsBat ? `no-ball, ${runs(b.runsBat)} off the bat` : "no-ball";
    case "bye": return `${runs(b.extras)} in byes`;
    case "legbye": return `${runs(b.extras)} in leg-byes`;
  }
  if (b.runsBat === 0) return "no run";
  if (b.runsBat === 4) return "FOUR";
  if (b.runsBat === 6) return "SIX";
  return runs(b.runsBat);
}

/** What the commentary may use for one ball. Read from the state just after it. */
export function ballFacts(b: Ball, state: MatchState): BallFacts {
  const inn = currentInnings(state);
  const line = inn.batters.find((x) => x.name === b.batter)!;
  return {
    seq: b.seq,
    over: `${b.over - 1}.${b.ball}`,
    batter: b.batter,
    bowler: b.bowler,
    result: resultText(b),
    delivery: b.delivery,
    zone: b.zone,
    ...(b.wicket && { dismissal: { how: HOW[b.wicket.kind], fielder: b.wicket.fielder } }),
    ...(b.freeHit && { freeHit: true as const }),
    teamScore: `${b.score.runs}/${b.score.wickets}`,
    batterScore: `${line.runs} off ${line.balls}`,
    ...(state.target !== null && b.innings === 2 && { target: state.target, runsNeeded: Math.max(0, state.target - inn.runs) }),
  };
}

// Things people love to add that the ball data doesn't hold.
const INVENTED = /\b(crowd|stands?|roar\w*|km|kmph|kph|mph|metres?|meters?|googly|doosra|bouncer|swing(?:s|ing)?|seam\w*|edge[ds]?|inside edge|dropped|review(?:ed)?|umpire|rain|record|first ball|slips?|gully|mid-?off|mid-?on|deep|sweep\w*|cut|pull(?:s|ed)?|drive[sn]?|drove|dive[sd]?|diving)\b/i;
const FALLEN = /\b(wicket|dismissed|bowled (?:him|them)|clean bowled|caught|lbw|stumped|run out|departs?|is gone|has to go|back to the pavilion)\b/i;

/** Checks one line of commentary against its ball: numbers, names, and what happened. */
export function commentaryFits(text: string, b: Ball, { seq: _seq, ...facts }: BallFacts, setup: MatchSetup): boolean {
  if (text.length < 8 || text.length > 200 || !isGrounded(text, facts, setup)) return false;
  if (INVENTED.test(text)) return false;
  // Field names such as "teamScore" are for the model, not for fans.
  if (/[a-z][A-Z]/.test(text)) return false;
  if (!b.wicket && FALLEN.test(text)) return false;
  if (b.wicket && !/wicket|out|gone|bowled|caught|lbw|stumped|depart|strike|dismiss/i.test(text)) return false;
  const boundary = b.runsBat === 4 || ((b.extraType === "bye" || b.extraType === "legbye") && b.extras === 4);
  if (!boundary && /\b(boundary|fence|ropes?)\b/i.test(text) && b.runsBat !== 6) return false;
  if (b.runsBat !== 6 && /\b(maximum|sixer|sails?|out of the (?:ground|park))\b/i.test(text)) return false;
  if (b.runs > 0 && /\b(dot ball|no runs?)\b/i.test(text)) return false;
  // "Full" and "short" are everyday words, so only the unmistakable terms are checked.
  if (DELIVERIES.some((d) => d !== "full" && d !== "short" && d !== b.delivery && !b.delivery?.includes(d) && has(text, d))) return false;
  return !ZONES.some((z) => z !== b.zone && z !== "point" && has(text, z));
}

export interface SummaryFact {
  id: string;
  fact: string;
}

/** What an innings summary may be built from, best story first. */
export function summaryFacts(inn: InningsState, target: number | null): { headline: string; facts: SummaryFact[] } {
  const bats = [...inn.batters].sort((a, b) => b.runs - a.runs || a.balls - b.balls);
  const bowls = [...inn.bowlers].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs);
  const over = inn.overs.reduce((best, o) => (o.runs > best.runs ? o : best));
  const sixes = inn.batters.reduce((n, b) => n + b.sixes, 0);
  const fours = inn.batters.reduce((n, b) => n + b.fours, 0);
  const s = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const top = bats[0]!;
  const second = bats[1]!;
  const best = bowls[0]!;
  const total = `${inn.batting.name} made ${inn.runs}/${inn.wickets} in ${formatOvers(inn.legalBalls)} overs`;
  const chase = target === null ? "" : inn.runs >= target ? `, reaching the target of ${target}` : inn.runs === target - 1 ? ", finishing level" : `, ${s(target - 1 - inn.runs, "run")} short`;
  return {
    headline: total + chase,
    facts: [
      { id: "top-batter", fact: `${top.name} top-scored with ${top.runs} off ${s(top.balls, "ball")}, with ${s(top.fours, "four")} and ${top.sixes === 1 ? "1 six" : `${top.sixes} sixes`}` },
      { id: "best-bowler", fact: `${best.name} was the pick of the bowlers with ${best.wickets}/${best.runs} in ${formatOvers(best.legalBalls)} overs` },
      { id: "big-over", fact: `Over ${over.over}, bowled by ${over.bowler}, was the most expensive and went for ${s(over.runs, "run")}` },
      { id: "second-batter", fact: `${second.name} added ${second.runs} off ${s(second.balls, "ball")}` },
      { id: "boundaries", fact: `${inn.batting.name} hit ${s(fours, "four")} and ${sixes === 1 ? "1 six" : `${sixes} sixes`}` },
      { id: "extras", fact: `${inn.bowling.name} gave away ${s(inn.extras.total, "extra")}` },
    ],
  };
}
