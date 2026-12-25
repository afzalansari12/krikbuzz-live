export type Bucket = "0-5" | "6-10" | "11+";
export const BUCKETS: readonly Bucket[] = ["0-5", "6-10", "11+"];

export type ExtraType = "wide" | "noball" | "bye" | "legbye";
export type WicketKind = "bowled" | "caught" | "lbw" | "stumped" | "runout";

export const DELIVERIES = ["yorker", "full", "good length", "back of a length", "short", "slower ball"] as const;
export type Delivery = (typeof DELIVERIES)[number];
export const ZONES = ["third man", "point", "cover", "long-off", "long-on", "midwicket", "square leg", "fine leg"] as const;
export type Zone = (typeof ZONES)[number];

export interface Wicket {
  kind: WicketKind;
  playerOut: string;
  fielder: string | null;
}

/** The outcome of one delivery, before it is given a place in the match. */
export interface Outcome {
  /** Runs off the bat. */
  runsBat: number;
  /** Wides, no-ball penalty, byes and leg-byes, including any that were run. */
  extras: number;
  extraType: ExtraType | null;
  wicket: Wicket | null;
  /** How it was bowled, such as "yorker". Null when that wasn't recorded. */
  delivery: Delivery | null;
  /** Where it was hit, such as "midwicket". Null when the bat didn't send it anywhere. */
  zone: Zone | null;
}

export interface Score {
  runs: number;
  wickets: number;
  /** Legal balls only, as cricket writes it: "3.4" is 3 overs and 4 balls. */
  overs: string;
  legalBalls: number;
  runRate: number;
}

/** One delivery, exactly as it is stored and sent over the WebSocket. */
export interface Ball extends Outcome {
  type: "ball";
  matchId: string;
  /** Increases by one with every ball of a match and never resets. */
  seq: number;
  /** The demo match is replayed forever. Each replay is a new round. */
  round: number;
  innings: 1 | 2;
  /** 1-based: the first over of an innings is over 1. */
  over: number;
  /** Legal ball number in the over. A wide or no-ball repeats the number. */
  ball: number;
  legal: boolean;
  freeHit: boolean;
  battingTeam: string;
  batter: string;
  nonStriker: string;
  bowler: string;
  /** Total runs from this ball: runsBat + extras. */
  runs: number;
  /** The innings score after this ball. */
  score: Score;
  overEnd: boolean;
  inningsEnd: boolean;
  matchEnd: boolean;
  /** Server time in epoch ms when the ball was stored. */
  ts: number;
}

export interface Team {
  name: string;
  short: string;
  /** Eleven names in batting order. */
  players: string[];
  /** Names of the six players who bowl. */
  bowlers: string[];
  keeper: string;
}

export interface MatchSetup {
  id: string;
  title: string;
  venue: string;
  oversPerInnings: number;
  /** teams[0] bats first. */
  teams: [Team, Team];
}

export type MatchStatus = "scheduled" | "live" | "completed";

export interface OverSlot {
  innings: 1 | 2;
  over: number;
}

export interface MatchSummary extends MatchSetup {
  status: MatchStatus;
  round: number;
  lastSeq: number;
  /** Seq of the last ball before this round. Fetch balls since here for the full scorecard. */
  roundStartSeq: number;
  innings: 1 | 2;
  battingTeam: string;
  score: Score;
  target: number | null;
  result: string | null;
  /** The next over that is still open for predictions. */
  nextOver: OverSlot | null;
}

export interface Commentary {
  ballSeq: number;
  text: string;
  source: "ai" | "template";
}

export interface InningsSummary {
  round: number;
  innings: 1 | 2;
  headline: string;
  highlights: string[];
  source: "ai" | "template";
}

export interface ChatMessage {
  id: number;
  userId: string;
  name: string;
  text: string;
  ts: number;
}

export interface LeaderboardRow {
  rank: number;
  userId: string;
  name: string;
  points: number;
  predictions: number;
  correct: number;
}

export interface Prediction {
  round: number;
  innings: 1 | 2;
  over: number;
  bucket: Bucket;
  status: "pending" | "scored" | "void";
  overRuns: number | null;
  points: number | null;
}

export interface User {
  id: string;
  email: string;
  name: string;
  role: "fan" | "admin";
}

export type ServerMessage =
  | { type: "hello"; matchId: string; round: number; lastSeq: number; oldestSeq: number; viewers: number }
  | Ball
  | ({ type: "commentary"; matchId: string } & Commentary)
  | ({ type: "summary"; matchId: string } & InningsSummary)
  | { type: "chat"; matchId: string; message: ChatMessage }
  | { type: "chat-removed"; matchId: string; id: number }
  | { type: "leaderboard"; matchId: string; leaderboard: LeaderboardRow[] }
  | { type: "status"; matchId: string; status: MatchStatus }
  | { type: "viewers"; matchId: string; viewers: number }
  | { type: "ready"; matchId: string; lastSeq: number };
