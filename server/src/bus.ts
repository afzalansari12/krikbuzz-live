import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import type { ServerMessage } from "../../shared/types.ts";

/** What servers tell each other: anything a fan should see, plus how many fans each one holds. */
export type BusEvent = ServerMessage | { type: "presence"; server: string; counts: Record<string, number> };

/**
 * Carries events to every server. publish() hands the event to this server
 * straight away and to the others through Redis, so a slow or missing Redis
 * never delays the fans connected here.
 */
export class Bus {
  readonly serverId = randomUUID();
  private readonly local = new EventEmitter();
  private pub: Redis | null = null;
  private sub: Redis | null = null;

  async connect(url: string | null): Promise<void> {
    if (!url) return;
    this.pub = new Redis(url, { maxRetriesPerRequest: 1 });
    this.sub = new Redis(url, { maxRetriesPerRequest: null });
    for (const c of [this.pub, this.sub]) c.on("error", (e) => console.error("[redis]", e.message));
    this.sub.on("message", (_channel, raw) => {
      const { from, event } = JSON.parse(raw) as { from: string; event: BusEvent };
      if (from !== this.serverId) this.local.emit("event", event);
    });
    await this.sub.subscribe("krikbuzz:events");
  }

  get redis(): Redis | null {
    return this.pub;
  }

  publish(event: BusEvent): void {
    this.local.emit("event", event);
    this.pub
      ?.publish("krikbuzz:events", JSON.stringify({ from: this.serverId, event }))
      .catch((e: Error) => console.error("[redis] publish failed:", e.message));
  }

  on(handler: (event: BusEvent) => void): void {
    this.local.on("event", handler);
  }

  async close(): Promise<void> {
    this.pub?.disconnect();
    this.sub?.disconnect();
  }
}
