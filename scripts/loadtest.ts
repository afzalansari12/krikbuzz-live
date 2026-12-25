/**
 * Opens many fans on one match and checks what the brief asks for: every ball
 * reaches every fan within a second, and a fan who drops out misses nothing.
 *
 *   npm run loadtest -- https://your-link.example --clients 50 --seconds 30
 *
 * Give several addresses, separated by commas, to spread the fans over servers.
 */
import { parseArgs } from "node:util";
import WebSocket from "ws";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { clients: { type: "string", default: "50" }, seconds: { type: "string", default: "30" }, match: { type: "string", default: "demo" } },
});
const urls = (positionals[0] ?? "http://localhost:8080").split(",").map((u) => u.replace(/\/$/, "").replace(/^http/, "ws"));
const count = Number(values.clients);
const seconds = Number(values.seconds);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Fan {
  url: string;
  ws: WebSocket | null;
  seqs: number[];
  live: boolean;
  drops: number;
}
const firstSeen = new Map<number, number>();
const spread: number[] = [];
const age: number[] = [];

function connect(fan: Fan): Promise<void> {
  return new Promise((resolve, reject) => {
    const last = fan.seqs.at(-1);
    const ws = new WebSocket(`${fan.url}/ws?matchId=${values.match}${last === undefined ? "" : `&since=${last}`}`);
    fan.ws = ws;
    fan.live = false;
    ws.on("open", resolve);
    ws.on("error", reject);
    ws.on("message", (raw) => {
      const now = Date.now();
      const m = JSON.parse(raw.toString());
      if (m.type === "ready") fan.live = true;
      if (m.type !== "ball") return;
      fan.seqs.push(m.seq);
      if (!fan.live) return;
      if (!firstSeen.has(m.seq)) firstSeen.set(m.seq, now);
      spread.push(now - firstSeen.get(m.seq)!);
      age.push(now - m.ts);
    });
  });
}

const fans: Fan[] = Array.from({ length: count }, (_, i) => ({ url: urls[i % urls.length]!, ws: null, seqs: [], live: false, drops: 0 }));
await Promise.all(fans.map(connect));
console.log(`${count} fans connected to ${urls.join(", ")}`);

// One fan in five loses the network for a few seconds, then comes back with its last seq.
const end = Date.now() + seconds * 1000;
await sleep(seconds * 300);
const unlucky = fans.filter((f, i) => i % 5 === 0 && f.seqs.length);
for (const f of unlucky) {
  f.ws!.terminate();
  f.drops++;
}
await sleep(Math.min(8000, seconds * 300));
await Promise.all(unlucky.map(connect));
await sleep(Math.max(0, end - Date.now()));

const last = Math.min(...fans.map((f) => f.seqs.at(-1) ?? 0));
let bad = 0;
for (const f of fans) {
  const gap = f.seqs.findIndex((s, i) => i > 0 && s !== f.seqs[i - 1]! + 1);
  if (gap >= 0 || !f.seqs.length) bad++;
}
const pct = (list: number[], p: number) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * p))] ?? NaN;
const balls = firstSeen.size;
const expected = Math.max(...firstSeen.keys()) - Math.min(...firstSeen.keys()) + 1;
console.log(`balls seen live: ${balls} (expected ${expected}), all fans up to at least seq ${last}`);
console.log(`stored to received:   p50 ${pct(age, 0.5)} ms   p99 ${pct(age, 0.99)} ms   max ${pct(age, 1)} ms   (needs both clocks to agree)`);
console.log(`first to last fan:    p50 ${pct(spread, 0.5)} ms   p99 ${pct(spread, 0.99)} ms   max ${pct(spread, 1)} ms`);
console.log(`dropped and rejoined: ${unlucky.length} fans, ${bad} fans with a gap, repeat or wrong order`);
for (const f of fans) f.ws?.terminate();
const ok = bad === 0 && balls === expected && pct(spread, 1) < 1000;
console.log(ok ? "PASS" : "FAIL");
process.exit(ok ? 0 : 1);
