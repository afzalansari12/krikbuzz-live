import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import type { Llm, LlmRequest } from "../src/ai/llm.ts";
import { createApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";

export const ADMIN = { email: "admin@test.dev", password: "admin-pass" };

export class FakeLlm implements Llm {
  names = ["fake"];
  available = true;
  backgroundAvailable = true;
  requests: LlmRequest[] = [];
  reply: (req: LlmRequest) => unknown | Promise<unknown> = () => null;
  async json(req: LlmRequest) {
    this.requests.push(req);
    return this.reply(req);
  }
}

export async function startApp(config: Partial<Config> = {}, llm = new FakeLlm()) {
  const app = await createApp(
    {
      port: 0, databaseUrl: null, dataDir: "memory://", redisUrl: null, jwtSecret: "x".repeat(32), admin: ADMIN,
      ballIntervalMs: 100, retainRounds: 12, commentaryIntervalMs: 0, commentaryCallsPerDay: 1e9, trustProxy: 0, ...config,
    },
    { llm },
  );
  await new Promise<void>((r) => app.server.listen(0, r));
  const { port } = app.server.address() as AddressInfo;
  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const res = await fetch(`http://localhost:${port}/api${path}`, {
      method,
      headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: res.status, headers: res.headers, body: (await res.json().catch(() => null)) as any };
  };
  let n = 0;
  return {
    app, llm, call, port,
    get: (path: string, token?: string) => call("GET", path, undefined, token),
    post: (path: string, body: unknown, token?: string) => call("POST", path, body, token),
    async fan(): Promise<string> {
      const res = await call("POST", "/auth/signup", { email: `fan${++n}-${Date.now()}@test.dev`, password: "secret-pass", name: `Fan ${n}` });
      return res.body.token;
    },
    admin: async (): Promise<string> => (await call("POST", "/auth/login", ADMIN)).body.token,
    ws: (matchId: string, since?: number | string) => watch(`ws://localhost:${port}/ws?matchId=${matchId}${since === undefined ? "" : `&since=${since}`}`),
  };
}

export function watch(url: string) {
  const ws = new WebSocket(url);
  const messages: any[] = [];
  ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
  return {
    ws, messages,
    seqs: () => messages.filter((m) => m.type === "ball").map((m) => m.seq as number),
    async until(ok: (messages: any[]) => boolean, ms = 8000) {
      const end = Date.now() + ms;
      while (!ok(messages)) {
        if (Date.now() > end) throw new Error(`Timed out. Last message: ${JSON.stringify(messages.at(-1))}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    },
  };
}
export const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
