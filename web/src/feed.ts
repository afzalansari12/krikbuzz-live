import { useEffect, useState, useSyncExternalStore } from "react";
import { applyBall, nextOpenOver, newMatch, type MatchState } from "../../shared/scoring.ts";
import type {
  Ball, ChatMessage, Commentary, InningsSummary, LeaderboardRow, MatchSetup, MatchStatus, OverSlot, ServerMessage,
} from "../../shared/types.ts";
import { api } from "./api.ts";

export type Link = "connecting" | "live" | "reconnecting" | "offline";

export interface Snapshot {
  phase: "loading" | "ready" | "error";
  error: string;
  link: Link;
  setup: MatchSetup | null;
  status: MatchStatus;
  round: number;
  /** Replaced on every change, so React sees it. */
  state: MatchState | null;
  lastBall: Ball | null;
  commentary: ReadonlyMap<number, Commentary>;
  summaries: InningsSummary[];
  /** How the round before this one ended. */
  previous: { round: number; result: string } | null;
  nextOver: (OverSlot & { round: number }) | null;
  viewers: number;
  chat: ChatMessage[] | null;
  leaderboard: LeaderboardRow[] | null;
  /** When the copy on screen was saved, if it isn't live. */
  savedAt: number | null;
}

interface Saved {
  setup: MatchSetup;
  round: number;
  balls: Ball[];
  commentary: Commentary[];
  summaries: InningsSummary[];
  at: number;
}

const PING_MS = 15_000;
const SILENT_MS = 8_000;
/** A tab left in the background lets go of its socket after this long, and catches up when it is opened again. */
const REST_MS = 60_000;

/**
 * Follows one match. It loads the round so far, then listens on the socket,
 * always asking for balls after the last one it has. Balls are applied only in
 * order, so what's on screen is right to the ball or marked as not live.
 */
export class Feed {
  private snap: Snapshot = {
    phase: "loading", error: "", link: "connecting", setup: null, status: "scheduled", round: 1, state: null, lastBall: null,
    commentary: new Map(), summaries: [], previous: null, nextOver: null, viewers: 0, chat: null, leaderboard: null, savedAt: null,
  };
  private listeners = new Set<() => void>();
  private balls: Ball[] = [];
  private state: MatchState | null = null;
  private ws: WebSocket | null = null;
  private lastSeq = 0;
  private tries = 0;
  private heardAt = 0;
  private timers = { retry: 0, ping: 0, frame: 0, save: 0, rest: 0 };
  private closed = false;

  constructor(readonly matchId: string) {
    window.addEventListener("online", this.retryNow);
    window.addEventListener("offline", this.wentOffline);
    document.addEventListener("visibilitychange", this.onVisibility);
    this.restore();
    void this.load();
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  get = (): Snapshot => this.snap;

  /** Gathers changes into one paint, so replaying 100 balls draws once. */
  private set(change: Partial<Snapshot>): void {
    this.snap = { ...this.snap, ...change };
    if (this.timers.frame) return;
    this.timers.frame = window.setTimeout(() => {
      this.timers.frame = 0;
      this.listeners.forEach((fn) => fn());
    }, 16);
  }

  load = async (): Promise<void> => {
    try {
      const { match, summaries, viewers } = await api.match(this.matchId);
      if (this.closed) return;
      if (match.round !== this.snap.round || !this.state || match.roundStartSeq > this.lastSeq) this.reset(match, match.round, match.roundStartSeq);
      this.set({ setup: match, status: match.status, summaries, viewers });
      const { balls, commentary } = await api.balls(this.matchId, this.lastSeq);
      if (this.closed) return;
      for (const c of commentary) this.addCommentary(c);
      for (const b of balls) this.addBall(b);
      this.set({ phase: "ready", error: "" });
      this.publish();
      this.connect();
      void api.chat(this.matchId).then(({ messages }) => this.mergeChat(messages)).catch(() => this.set({ chat: this.snap.chat ?? [] }));
      void this.loadLeaderboard();
    } catch (err) {
      if (this.closed) return;
      const link = navigator.onLine ? "reconnecting" : "offline";
      if (this.snap.phase === "ready") this.set({ link });
      else this.set({ phase: "error", error: (err as Error).message, link });
      this.retryLater();
    }
  };

  loadLeaderboard = async (): Promise<void> => {
    try {
      this.set({ leaderboard: (await api.leaderboard(this.matchId)).leaderboard });
    } catch {
      this.set({ leaderboard: this.snap.leaderboard ?? [] });
    }
  };

  private reset(setup: MatchSetup, round: number, seq: number): void {
    this.balls = [];
    this.state = newMatch(setup);
    this.lastSeq = seq;
    this.set({ setup, round, lastBall: null, commentary: new Map(), summaries: this.snap.summaries.filter((s) => s.round >= round - 1) });
  }

  private connect(): void {
    if (this.closed || (this.ws && this.ws.readyState <= WebSocket.OPEN)) return;
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${scheme}://${location.host}/ws?matchId=${encodeURIComponent(this.matchId)}&since=${this.lastSeq}`);
    this.ws = ws;
    this.heardAt = Date.now();
    ws.onmessage = (e) => {
      if (ws !== this.ws) return;
      this.heardAt = Date.now();
      this.hear(JSON.parse(e.data) as ServerMessage);
    };
    ws.onclose = () => {
      if (ws !== this.ws || this.closed) return;
      this.ws = null;
      this.set({ link: navigator.onLine ? "reconnecting" : "offline" });
      this.retryLater();
    };
    // A phone that changes network often leaves a socket that looks open but is dead.
    clearInterval(this.timers.ping);
    this.timers.ping = window.setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send("ping");
      setTimeout(() => {
        if (ws === this.ws && Date.now() - this.heardAt > SILENT_MS) this.drop();
      }, SILENT_MS + 500);
    }, PING_MS);
  }

  private drop(): void {
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.set({ link: navigator.onLine ? "reconnecting" : "offline" });
    this.retryLater();
  }

  private retryLater(): void {
    clearTimeout(this.timers.retry);
    // The random part spreads fans out when a server restarts and all of them come back at once.
    const wait = Math.min(10_000, 500 * 2 ** this.tries++) * (0.5 + Math.random());
    this.timers.retry = window.setTimeout(this.again, wait);
  }

  private again = (): void => {
    if (this.closed) return;
    if (this.snap.phase === "ready" && !this.snap.savedAt) this.connect();
    else void this.load();
  };

  private retryNow = (): void => {
    if (document.hidden || this.ws || this.snap.phase === "loading") return;
    this.tries = 0;
    clearTimeout(this.timers.retry);
    this.again();
  };

  private onVisibility = (): void => {
    clearTimeout(this.timers.rest);
    if (document.hidden) this.timers.rest = window.setTimeout(this.rest, REST_MS);
    else this.retryNow();
  };

  /** Wicket alerts come by push, so they still arrive while the socket is closed. */
  private rest = (): void => {
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    clearTimeout(this.timers.retry);
    this.set({ link: navigator.onLine ? "reconnecting" : "offline" });
  };

  private wentOffline = (): void => this.drop();

  private hear(m: ServerMessage): void {
    switch (m.type) {
      case "hello":
        this.set({ viewers: m.viewers });
        // Away for so long that balls we need are gone: start again from the current round.
        if (m.oldestSeq > this.lastSeq + 1 && m.lastSeq > this.lastSeq) this.startOver();
        // The server's match was set back, so our seq means nothing there.
        else if (m.lastSeq < this.lastSeq) this.startOver();
        break;
      case "ready":
        this.tries = 0;
        this.set({ link: "live", savedAt: null });
        setTimeout(this.fillCommentary, Math.random() * 2000);
        break;
      case "ball":
        if (m.seq > this.lastSeq + 1) return this.startOver();
        this.addBall(m);
        this.publish();
        break;
      case "commentary":
        this.addCommentary(m);
        break;
      case "summary":
        this.set({ summaries: [...this.snap.summaries.filter((s) => s.round !== m.round || s.innings !== m.innings), m] });
        break;
      case "chat":
        this.mergeChat([m.message]);
        break;
      case "chat-removed":
        this.dropChat(m.id);
        break;
      case "leaderboard":
        this.set({ leaderboard: m.leaderboard });
        break;
      case "status":
        this.set({ status: m.status });
        break;
      case "viewers":
        this.set({ viewers: m.viewers });
    }
  }

  /** The socket replays missed balls but not their commentary, so fetch any lines we don't have. */
  private fillCommentary = async (): Promise<void> => {
    const missing = this.balls.find((b) => !this.snap.commentary.has(b.seq));
    if (!missing || this.closed) return;
    const { commentary } = await api.balls(this.matchId, missing.seq - 1).catch(() => ({ commentary: [] }));
    for (const c of commentary) if (this.balls.length && c.ballSeq >= this.balls[0]!.seq) this.addCommentary(c);
  };

  private startOver(): void {
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.state = null;
    void this.load();
  }

  private addBall(b: Ball): void {
    if (b.seq <= this.lastSeq || !this.snap.setup) return;
    if (b.round !== this.snap.round) {
      const result = this.state?.result;
      this.reset(this.snap.setup, b.round, b.seq - 1);
      this.set({ previous: result ? { round: b.round - 1, result } : null });
    }
    applyBall(this.state!, b);
    this.balls.push(b);
    this.lastSeq = b.seq;
    this.set({ lastBall: b, status: b.matchEnd ? "completed" : "live" });
  }

  private publish(): void {
    const s = this.state!;
    const open = nextOpenOver(s);
    const nextOver = open ? { round: this.snap.round, ...open } : this.matchId === "demo" ? { round: this.snap.round + 1, innings: 1 as const, over: 1 } : null;
    this.set({ state: { ...s, innings: [...s.innings] }, nextOver });
    // Saving on every ball would be wasteful. A few seconds behind is fine for offline.
    this.timers.save ||= window.setTimeout(() => {
      this.timers.save = 0;
      this.save();
    }, 4000);
  }

  private addCommentary(c: Commentary): void {
    this.set({ commentary: new Map(this.snap.commentary).set(c.ballSeq, { ballSeq: c.ballSeq, text: c.text, source: c.source }) });
  }

  mergeChat(messages: ChatMessage[]): void {
    const all = new Map([...(this.snap.chat ?? []), ...messages].map((m) => [m.id, m]));
    this.set({ chat: [...all.values()].sort((a, b) => a.id - b.id).slice(-100) });
  }

  dropChat(id: number): void {
    this.set({ chat: this.snap.chat?.filter((m) => m.id !== id) ?? null });
  }

  private get key(): string {
    return `krikbuzz:match:${this.matchId}`;
  }

  private save(): void {
    if (!this.snap.setup || !this.balls.length) return;
    const saved: Saved = { setup: this.snap.setup, round: this.snap.round, balls: this.balls, commentary: [...this.snap.commentary.values()], summaries: this.snap.summaries, at: Date.now() };
    try {
      localStorage.setItem(this.key, JSON.stringify(saved));
    } catch {
      // Storage is full or blocked. Only the offline copy is lost.
    }
  }

  private restore(): void {
    try {
      const saved = JSON.parse(localStorage.getItem(this.key) ?? "null") as Saved | null;
      if (!saved?.balls.length) return;
      this.reset(saved.setup, saved.round, saved.balls[0]!.seq - 1);
      for (const b of saved.balls) this.addBall(b);
      for (const c of saved.commentary) this.addCommentary(c);
      this.set({ phase: "ready", summaries: saved.summaries, savedAt: saved.at, link: navigator.onLine ? "connecting" : "offline" });
      this.publish();
    } catch {
      localStorage.removeItem(this.key);
      this.state = null;
    }
  }

  close(): void {
    this.closed = true;
    window.removeEventListener("online", this.retryNow);
    window.removeEventListener("offline", this.wentOffline);
    document.removeEventListener("visibilitychange", this.onVisibility);
    clearTimeout(this.timers.retry);
    clearTimeout(this.timers.rest);
    clearTimeout(this.timers.save);
    clearInterval(this.timers.ping);
    this.ws?.close();
  }
}

export function useFeed(matchId: string): { feed: Feed | null; snap: Snapshot | null } {
  const [feed, setFeed] = useState<Feed | null>(null);
  useEffect(() => {
    const f = new Feed(matchId);
    setFeed(f);
    return () => f.close();
  }, [matchId]);
  const snap = useSyncExternalStore(feed?.subscribe ?? noop, () => feed?.get() ?? null);
  return feed?.matchId === matchId ? { feed, snap } : { feed: null, snap: null };
}
const noop = () => () => {};
