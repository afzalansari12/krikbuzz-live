interface Provider {
  name: string;
  url: string;
  key: string;
  model: string;
  extra: Record<string, unknown>;
  /** Commentary and fans' own requests rest separately, so a quota hit by one doesn't silence the other. */
  pausedUntil: { background: number; live: number };
  lastStatus: number | null;
}

const env = process.env;

// All three speak the same chat completions API. A provider is on when its key is set.
const KNOWN = [
  {
    name: "gemini", key: env.GEMINI_API_KEY, model: env.GEMINI_MODEL || "gemini-3.5-flash-lite", extra: {},
    url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
  },
  {
    name: "groq", key: env.GROQ_API_KEY, model: env.GROQ_MODEL || "openai/gpt-oss-20b", extra: { reasoning_effort: "low" },
    url: "https://api.groq.com/openai/v1/chat/completions",
  },
  {
    name: "openrouter", key: env.OPENROUTER_API_KEY, model: env.OPENROUTER_MODEL || "google/gemini-3.5-flash-lite", extra: {},
    url: "https://openrouter.ai/api/v1/chat/completions",
  },
];

export interface LlmRequest {
  system: string;
  /** Sent as JSON, so text from fans stays data and is never mixed into the instructions. */
  input: unknown;
  timeoutMs: number;
  maxTokens?: number;
  /** For work nobody is waiting on, such as commentary. */
  background?: boolean;
}

export interface Llm {
  readonly names: string[];
  readonly available: boolean;
  readonly backgroundAvailable: boolean;
  /** The model's JSON reply, or null when no provider gave a usable one in time. */
  json(req: LlmRequest): Promise<unknown>;
}

/** Tries each provider in turn. One that fails or hits its quota rests while the others carry on. */
export class LlmChain implements Llm {
  private readonly providers: Provider[];

  constructor(providers: { name: string; url: string; key: string | undefined; model: string; extra: Record<string, unknown> }[] = KNOWN) {
    this.providers = providers.flatMap((p) => (p.key ? [{ ...p, key: p.key, pausedUntil: { background: 0, live: 0 }, lastStatus: null }] : []));
  }

  get names(): string[] {
    return this.providers.map((p) => `${p.name}:${p.model}`);
  }
  get available(): boolean {
    return this.providers.some((p) => p.pausedUntil.live <= Date.now());
  }
  get backgroundAvailable(): boolean {
    return this.providers.some((p) => p.pausedUntil.background <= Date.now());
  }
  /** Whether each provider is answering, for checking a deployment. Holds no keys. */
  status(): { provider: string; model: string; lastStatus: number | null; commentaryPaused: boolean }[] {
    return this.providers.map((p) => ({
      provider: p.name, model: p.model, lastStatus: p.lastStatus, commentaryPaused: p.pausedUntil.background > Date.now(),
    }));
  }

  async json(req: LlmRequest): Promise<unknown> {
    const deadline = Date.now() + req.timeoutMs;
    const lane = req.background ? "background" : "live";
    // A fan is waiting, so a busy provider gets a second try. Commentary just waits for its next turn.
    for (let attempt = 0; attempt < (req.background ? 1 : 2); attempt++) {
      let busy = false;
      for (const p of this.providers) {
        const left = deadline - Date.now();
        if (p.pausedUntil[lane] > Date.now() || left < 300) continue;
        try {
          const res = await this.request(p, req, left);
          p.lastStatus = res.status;
          if (res.ok) return readReply(await res.json());
          console.error(`[llm] ${p.name} answered ${res.status}:`, (await res.text()).slice(0, 300));
          if (res.status === 429 || res.status >= 500) {
            busy = true;
            const wait = Number(res.headers.get("retry-after")) * 1000 || 0;
            if (req.background) p.pausedUntil.background = Date.now() + Math.min(Math.max(wait, 60_000), 600_000);
            else if (attempt > 0) p.pausedUntil.live = Date.now() + 5000;
          } else {
            // A bad key or model name won't fix itself.
            p.pausedUntil.background = p.pausedUntil.live = Date.now() + 600_000;
          }
        } catch (err) {
          console.error(`[llm] ${p.name} failed:`, (err as Error).message);
        }
      }
      if (!busy) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    return null;
  }

  private request(p: Provider, req: LlmRequest, timeoutMs: number): Promise<Response> {
    return fetch(p.url, {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${p.key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: p.model,
        temperature: 0.4,
        max_tokens: req.maxTokens ?? 800,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: req.system },
          { role: "user", content: JSON.stringify(req.input) },
        ],
        ...p.extra,
      }),
    });
  }
}

function readReply(body: unknown): unknown {
  const content = (body as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content ?? "";
  return JSON.parse(content.replace(/^\s*```(?:json)?|```\s*$/g, ""));
}
