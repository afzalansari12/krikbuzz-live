import type { Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import type { ServerMessage } from "../../shared/types.ts";
import type { Bus } from "./bus.ts";
import type { LiveMatch } from "./matches.ts";

const REPLAY_CHUNK = 200;
/** A fan this far behind is cut off. They reconnect with their last seq and lose nothing. */
const MAX_BUFFERED = 2 * 1024 * 1024;
const HEARTBEAT_MS = 25_000;
const PRESENCE_MS = 5_000;

interface Fan {
  ws: WebSocket;
  match: LiveMatch;
  /** The last ball this fan was sent. */
  seq: number;
  /** False while missed balls are being replayed, when live ones must wait. */
  live: boolean;
  alive: boolean;
}

/** Keeps the open sockets of this server and sends each ball to every fan of its match. */
export class Hub {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  private readonly fans = new Map<string, Set<Fan>>();
  private readonly presence = new Map<string, { at: number; counts: Record<string, number> }>();
  private readonly lastViewers = new Map<string, number>();
  private readonly timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly matches: ReadonlyMap<string, LiveMatch>,
    private readonly bus: Bus,
  ) {
    for (const id of matches.keys()) this.fans.set(id, new Set());
    this.timers.push(setInterval(() => this.heartbeat(), HEARTBEAT_MS), setInterval(() => this.sharePresence(), PRESENCE_MS));
  }

  attach(server: Server): void {
    server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      if (url.pathname !== "/ws") return refuse("404 Not Found");
      const match = this.matches.get(url.searchParams.get("matchId") ?? "");
      if (!match) return refuse("404 Not Found");
      const raw = url.searchParams.get("since");
      const since = raw === null || raw === "" ? null : Number(raw);
      if (since !== null && (!Number.isInteger(since) || since < 0)) return refuse("400 Bad Request");
      this.wss.handleUpgrade(req, socket, head, (ws) => this.join(ws, match, since));
    });
  }

  private join(ws: WebSocket, match: LiveMatch, since: number | null): void {
    // With no "since" the fan only wants live balls. A "since" from the future can't be right, so it counts as now.
    const fan: Fan = { ws, match, seq: Math.min(since ?? match.lastSeq, match.lastSeq), live: false, alive: true };
    this.fans.get(match.id)!.add(fan);
    ws.on("pong", () => (fan.alive = true));
    ws.on("message", (data) => {
      fan.alive = true;
      if (data.toString() === "ping") ws.send('{"type":"pong"}');
    });
    ws.on("error", () => ws.terminate());
    ws.on("close", () => this.fans.get(match.id)!.delete(fan));
    this.send(fan, {
      type: "hello", matchId: match.id, round: match.round, lastSeq: match.lastSeq, oldestSeq: match.oldestSeq, viewers: this.viewers(match.id),
    });
    void this.replay(fan);
  }

  /**
   * Sends missed balls in order, then goes live. The check that nothing is
   * left and the switch to live happen with no await between them, so no ball
   * can slip in unseen or be sent twice.
   */
  private async replay(fan: Fan): Promise<void> {
    while (fan.ws.readyState === WebSocket.OPEN) {
      const frames = fan.match.framesAfter(fan.seq, REPLAY_CHUNK);
      if (!frames.length) {
        fan.live = true;
        this.send(fan, { type: "ready", matchId: fan.match.id, lastSeq: fan.match.lastSeq });
        return;
      }
      const first = Math.max(fan.seq + 1, fan.match.oldestSeq);
      for (const f of frames) fan.ws.send(f);
      fan.seq = first + frames.length - 1;
      // Let other fans' work run, and wait for a slow phone to drain.
      do await new Promise((r) => (fan.ws.bufferedAmount > MAX_BUFFERED / 4 ? setTimeout(r, 50) : setImmediate(r)));
      while (fan.ws.readyState === WebSocket.OPEN && fan.ws.bufferedAmount > MAX_BUFFERED / 4);
    }
  }

  broadcastBall(match: LiveMatch, seq: number, frame: string): void {
    for (const fan of this.fans.get(match.id)!) {
      if (!fan.live || fan.seq >= seq) continue;
      if (fan.ws.bufferedAmount > MAX_BUFFERED) {
        fan.ws.terminate();
        continue;
      }
      fan.ws.send(frame);
      fan.seq = seq;
    }
  }

  /** Commentary, chat and the rest: nice to have, so a fan who is behind just misses it. */
  broadcast(matchId: string, message: ServerMessage): void {
    const frame = JSON.stringify(message);
    for (const fan of this.fans.get(matchId) ?? []) {
      if (fan.live && fan.ws.bufferedAmount < MAX_BUFFERED / 2) fan.ws.send(frame);
    }
  }

  private send(fan: Fan, message: ServerMessage): void {
    fan.ws.send(JSON.stringify(message));
  }

  /** Fans watching on all servers. */
  viewers(matchId: string): number {
    let total = this.fans.get(matchId)?.size ?? 0;
    for (const p of this.presence.values()) total += p.counts[matchId] ?? 0;
    return total;
  }

  setPresence(server: string, counts: Record<string, number>): void {
    if (server !== this.bus.serverId) this.presence.set(server, { at: Date.now(), counts });
  }

  private sharePresence(): void {
    for (const [id, p] of this.presence) if (p.at < Date.now() - PRESENCE_MS * 3) this.presence.delete(id);
    const counts = Object.fromEntries([...this.fans].map(([id, set]) => [id, set.size]));
    this.bus.publish({ type: "presence", server: this.bus.serverId, counts });
    for (const id of this.fans.keys()) {
      const viewers = this.viewers(id);
      if (this.lastViewers.get(id) !== viewers) this.broadcast(id, { type: "viewers", matchId: id, viewers });
      this.lastViewers.set(id, viewers);
    }
  }

  private heartbeat(): void {
    for (const set of this.fans.values()) {
      for (const fan of set) {
        if (!fan.alive) fan.ws.terminate();
        else {
          fan.alive = false;
          fan.ws.ping();
        }
      }
    }
  }

  close(): void {
    this.timers.forEach(clearInterval);
    // 1012 is "service restart". Clients reconnect with their last seq.
    for (const set of this.fans.values()) for (const fan of set) fan.ws.close(1012);
    this.wss.close();
  }
}
