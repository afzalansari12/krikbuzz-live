import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { LlmChain } from "../src/ai/llm.ts";
import { moderate } from "../src/ai/moderation.ts";

let server: Server;
let base = "";
const hits: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(req.url!);
    if (req.url === "/busy") return void res.writeHead(429, { "retry-after": "20" }).end("quota");
    if (req.url === "/slow") return;
    const content = req.url === "/fenced" ? '```json\n{"allow":false}\n```' : "not json";
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const chain = (...paths: string[]) => new LlmChain(paths.map((p) => ({ name: p, url: base + p, key: "k", model: "m", extra: {} })));

it("moves to the next provider on a quota error", async () => {
  const llm = chain("/busy", "/fenced");
  expect(await llm.json({ system: "", input: {}, timeoutMs: 2000 })).toEqual({ allow: false });
  await llm.json({ system: "", input: {}, timeoutMs: 2000 });
  expect(hits).toEqual(["/busy", "/fenced", "/busy", "/fenced"]);
});
it("keeps answering fans while commentary rests", async () => {
  const llm = chain("/busy");
  await llm.json({ system: "", input: {}, timeoutMs: 1000, background: true });
  expect(llm.backgroundAvailable).toBe(false);
  expect(llm.available).toBe(true);
});
it("gives up in time, and says when it can't be used", async () => {
  const began = Date.now();
  expect(await chain("/slow").json({ system: "", input: {}, timeoutMs: 400 })).toBeNull();
  expect(Date.now() - began).toBeLessThan(1500);
  expect(chain().available).toBe(false);
});
it("lets clean chat through when the model's reply is unusable", async () => {
  expect(await moderate(chain("/junk"), "good over")).toEqual({ allow: true, by: "fallback" });
  expect(await moderate(chain("/fenced"), "good over")).toEqual({ allow: false, by: "ai" });
});
