interface Provider {
  name: string;
  url: string;
  key: string;
  model: string;
  extra: Record<string, unknown>;
  pausedUntil: number;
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
}

export interface Llm {
  readonly names: string[];
  readonly available: boolean;
  /** The model's JSON reply, or null when no provider gave a usable one in time. */
  json(req: LlmRequest): Promise<unknown>;
}

/** Tries each provider in turn. One that fails or hits its quota rests while the others carry on. */
export class LlmChain implements Llm {
  private readonly providers: Provider[];

  constructor(providers: { name: string; url: string; key: string | undefined; model: string; extra: Record<string, unknown> }[] = KNOWN) {
    this.providers = providers.flatMap((p) => (p.key ? [{ ...p, key: p.key, pausedUntil: 0 }] : []));
  }

  get names(): string[] {
    return this.providers.map((p) => `${p.name}:${p.model}`);
  }
  get available(): boolean {
    return this.providers.some((p) => p.pausedUntil <= Date.now());
  }

  async json(req: LlmRequest): Promise<unknown> {
    const deadline = Date.now() + req.timeoutMs;
    for (const p of this.providers) {
      const left = deadline - Date.now();
      if (p.pausedUntil > Date.now() || left < 300) continue;
      try {
        const res = await fetch(p.url, {
          method: "POST",
          signal: AbortSignal.timeout(left),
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
        if (!res.ok) {
          const wait = Number(res.headers.get("retry-after")) * 1000;
          // A bad key or model won't fix itself soon. A quota or an outage might.
          p.pausedUntil = Date.now() + (res.status === 429 || res.status >= 500 ? Math.min(Math.max(wait || 30_000, 5_000), 600_000) : 600_000);
          console.error(`[llm] ${p.name} answered ${res.status}:`, (await res.text()).slice(0, 200));
          continue;
        }
        const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
        const content = body.choices?.[0]?.message?.content ?? "";
        return JSON.parse(content.replace(/^\s*```(?:json)?|```\s*$/g, ""));
      } catch (err) {
        console.error(`[llm] ${p.name} failed:`, (err as Error).message);
      }
    }
    return null;
  }
}
