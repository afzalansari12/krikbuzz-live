import type { Ball, Commentary, InningsSummary } from "../../../shared/types.ts";
import type { InningsState, MatchState } from "../../../shared/scoring.ts";
import type { LiveMatch } from "../matches.ts";
import { ballFacts, commentaryFits, isGrounded, resultText, summaryFacts, type BallFacts } from "./facts.ts";
import type { Llm } from "./llm.ts";

const MAX_BATCH = 8;

const COMMENTARY_PROMPT = `You are a lively cricket commentator. The user message is JSON: "balls", a list of deliveries.
Write one line for each ball, at most 22 words, in plain spoken English with energy that fits the moment.
Use only what that ball's own data says. Never add a number, a player, a shot, a fielding position, a speed, the crowd or the weather if it is not in the data.
"delivery" is how it was bowled and "zone" is where it was hit. "teamScore" and "batterScore" are after the ball. Mention scores rarely, and never write these field names.
Never use "he" or "she" for a player. Vary your openings.
Reply with JSON only: {"lines":[{"seq":<seq>,"text":"<line>"}]}`;

const SUMMARY_PROMPT = `You write the summary shown when a cricket innings ends. The user message is JSON: a "headline" fact and a list of "facts" with ids.
Pick the three facts that tell the story best and rewrite each as one lively sentence of at most 25 words. Rewrite the headline too, at most 18 words.
Each sentence may use only the names and numbers of its own fact. Add nothing else. Never use "he" or "she" for a player.
Reply with JSON only: {"headline":"...","highlights":[{"id":"<fact id>","text":"..."}]}`;

interface Pending {
  ball: Ball;
  facts: BallFacts;
}

/**
 * Writes a line for every ball after the ball has gone out, so the live feed
 * never waits for it. Balls that arrive while a request is running go into the
 * next one together. Any line that fails the checks is replaced by a template.
 */
export class Commentator {
  private readonly pending = new Map<LiveMatch, Pending[]>();
  private busy = false;
  private lastCall = 0;
  private timer: NodeJS.Timeout | null = null;
  /** The Pacific day, which is when Gemini's free quota resets, on which the calls ran out. */
  private spentOn = "";

  constructor(
    private readonly llm: Llm,
    private readonly opts: { intervalMs: number; callsPerDay: number },
    /** Counts one call for a day and returns the day's total. Kept in the database, so a restart doesn't start it again. */
    private readonly countCall: (day: string) => Promise<number>,
    private readonly watched: (matchId: string) => boolean,
    private readonly publish: (match: LiveMatch, lines: Commentary[]) => Promise<void>,
  ) {}

  add(match: LiveMatch, ball: Ball, state: MatchState): void {
    const item = { ball, facts: ballFacts(ball, state) };
    // Free quotas are small, so the model only speaks when someone is listening.
    if (!this.llm.backgroundAvailable || !this.watched(match.id) || this.spent()) {
      void this.emit(match, [template(item)]);
      return;
    }
    const list = this.pending.get(match) ?? [];
    list.push(item);
    this.pending.set(match, list);
    this.schedule();
  }

  private schedule(): void {
    if (this.busy || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, Math.max(0, this.lastCall + this.opts.intervalMs - Date.now()));
  }

  private async flush(): Promise<void> {
    const next = [...this.pending].find(([, list]) => list.length);
    if (!next) return;
    const [match, list] = next;
    const batch = list.splice(0, MAX_BATCH);
    this.pending.delete(match);
    if (list.length) this.pending.set(match, list);
    this.busy = true;
    this.lastCall = Date.now();
    try {
      const allowed = await this.mayCall();
      const reply = allowed && await this.llm.json({ system: COMMENTARY_PROMPT, input: { balls: batch.map((b) => b.facts) }, timeoutMs: 8000, background: true });
      const lines = Array.isArray((reply as any)?.lines) ? ((reply as any).lines as any[]) : [];
      await this.emit(match, batch.map((item) => {
        const text = lines.find((l) => l?.seq === item.ball.seq)?.text;
        const ok = typeof text === "string" && commentaryFits(text.trim(), item.ball, item.facts, match.setup);
        return ok ? { ballSeq: item.ball.seq, text: text.trim(), source: "ai" as const } : template(item);
      }));
    } finally {
      this.busy = false;
      if (this.pending.size) this.schedule();
    }
  }

  private spent(): boolean {
    return this.spentOn === today();
  }

  private async mayCall(): Promise<boolean> {
    const day = today();
    const count = await this.countCall(day).catch(() => 0);
    if (count >= this.opts.callsPerDay) this.spentOn = day;
    return count <= this.opts.callsPerDay;
  }

  private async emit(match: LiveMatch, lines: Commentary[]): Promise<void> {
    await this.publish(match, lines).catch((err: Error) => console.error("[commentary] not saved:", err.message));
  }

  async summarise(match: LiveMatch, round: number, inn: InningsState, target: number | null): Promise<InningsSummary> {
    const { headline, facts } = summaryFacts(inn, target);
    const plain: InningsSummary = {
      round, innings: inn.innings, headline: `${headline}.`, highlights: facts.slice(0, 3).map((f) => `${f.fact}.`), source: "template",
    };
    if (!this.llm.backgroundAvailable) return plain;
    const reply = (await this.llm.json({ system: SUMMARY_PROMPT, input: { headline, facts }, timeoutMs: 12_000, background: true })) as any;
    if (typeof reply?.headline !== "string" || !Array.isArray(reply.highlights)) return plain;
    // Each sentence is checked against its own fact, so a number can't move from one player to another.
    const good = new Map<string, string>();
    for (const h of reply.highlights) {
      const fact = facts.find((f) => f.id === h?.id);
      if (fact && typeof h.text === "string" && h.text.length <= 240 && isGrounded(h.text, fact.fact, match.setup)) good.set(fact.id, h.text.trim());
    }
    if (good.size < 3 || !isGrounded(reply.headline, headline, match.setup)) return plain;
    return { ...plain, headline: reply.headline.trim(), highlights: [...good.values()].slice(0, 3), source: "ai" };
  }

  close(): void {
    if (this.timer) clearTimeout(this.timer);
  }
}

const today = (): string => new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });

const pickBy = (seq: number, options: string[]): string => options[seq % options.length]!;

/** A plain line made from the ball data, for when there is no model or its line failed a check. */
export function template({ ball: b, facts }: Pending): Commentary {
  const last = b.batter.split(" ").at(-1)!;
  const ball = b.delivery === "full" || b.delivery === "short" ? `${b.delivery} ball` : (b.delivery ?? "ball");
  const Ball = ball[0]!.toUpperCase() + ball.slice(1);
  const to = b.zone ? ` through ${b.zone}` : "";
  const say = (): string => {
    if (b.wicket) {
      const f = b.wicket.fielder;
      switch (b.wicket.kind) {
        case "bowled": return pickBy(b.seq, [`Bowled! ${b.bowler} hits the stumps and ${b.batter} is gone for ${facts.batterScore}.`, `${Ball} from ${b.bowler}, and ${b.batter} is bowled.`]);
        case "caught": return pickBy(b.seq, [`Caught! ${f} takes it and ${b.batter} is out for ${facts.batterScore}.`, `${b.batter} finds ${f}, and ${b.bowler} has the wicket.`]);
        case "lbw": return `LBW! ${b.bowler} traps ${b.batter} in front with a ${ball}.`;
        case "stumped": return `Stumped! ${f} is quick with the gloves and ${b.batter} is out off ${b.bowler}.`;
        case "runout": return `Run out! They come back for a second, but ${f} beats ${b.batter} to it.`;
      }
    }
    switch (b.extraType) {
      case "wide": return b.extras > 1 ? `Wide from ${b.bowler}, and it costs ${b.extras} in all.` : `${b.bowler} strays, and that's a wide.`;
      case "noball": return b.runsBat ? `No-ball from ${b.bowler}, and ${last} takes ${b.runsBat} off it too. Free hit next.` : `No-ball from ${b.bowler}. Free hit next.`;
      case "bye":
      case "legbye": return `${b.extras} ${b.extraType === "bye" ? "bye" : "leg-bye"}${b.extras === 1 ? "" : "s"} added to the total.`;
    }
    if (b.runsBat === 6) return pickBy(b.seq, [`Six! ${b.batter} sends the ${ball} over ${b.zone}.`, `That's huge from ${last}. Six more over ${b.zone}.`]);
    if (b.runsBat === 4) return pickBy(b.seq, [`Four! ${b.batter} finds the gap${to}.`, `${Ball} from ${b.bowler}, and ${last} puts it away${to} for four.`]);
    if (b.runsBat === 0) return pickBy(b.seq, [`${Ball} from ${b.bowler}, no run.`, `${last} can't get ${b.bowler} away.`, `Tidy from ${b.bowler}. Dot ball.`]);
    const n = b.runsBat === 1 ? "a single" : `${b.runsBat} runs`;
    return pickBy(b.seq, [`${last} works it${to} for ${n}.`, `${Ball} from ${b.bowler}, and they take ${n}${to}.`]);
  };
  return { ballSeq: b.seq, text: say() || resultText(b), source: "template" };
}
