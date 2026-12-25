const env = process.env;

const num = (name: string, fallback: number, min = 0): number => {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) throw new Error(`${name} must be a number of at least ${min}, got "${raw}"`);
  return n;
};

export interface Config {
  port: number;
  databaseUrl: string | null;
  /** Where the built-in database keeps its files when there is no DATABASE_URL. */
  dataDir: string;
  redisUrl: string | null;
  jwtSecret: string | null;
  admin: { email: string; password: string } | null;
  ballIntervalMs: number;
  /** Finished rounds of a match kept for replay. Older ones are deleted. */
  retainRounds: number;
  commentaryIntervalMs: number;
  commentaryCallsPerDay: number;
  trustProxy: number;
}

export function loadConfig(): Config {
  if (Boolean(env.ADMIN_EMAIL) !== Boolean(env.ADMIN_PASSWORD)) {
    throw new Error("Set both ADMIN_EMAIL and ADMIN_PASSWORD, or neither");
  }
  if (env.JWT_SECRET && env.JWT_SECRET.length < 32) throw new Error("JWT_SECRET must be at least 32 characters");
  const ballIntervalMs = num("BALL_INTERVAL_MS", 2500, 50);
  if (ballIntervalMs > 2900) throw new Error("BALL_INTERVAL_MS must be 2900 or less: the demo owes fans a ball every 3 seconds");
  return {
    port: num("PORT", 8080),
    databaseUrl: env.DATABASE_URL || null,
    dataDir: env.DATA_DIR || "data/pg",
    redisUrl: env.REDIS_URL || null,
    jwtSecret: env.JWT_SECRET || null,
    admin: env.ADMIN_EMAIL && env.ADMIN_PASSWORD ? { email: env.ADMIN_EMAIL.trim().toLowerCase(), password: env.ADMIN_PASSWORD } : null,
    ballIntervalMs,
    retainRounds: num("RETAIN_ROUNDS", 12, 1),
    commentaryIntervalMs: num("COMMENTARY_INTERVAL_MS", 12_000),
    commentaryCallsPerDay: num("COMMENTARY_CALLS_PER_DAY", 1200),
    trustProxy: num("TRUST_PROXY", 1),
  };
}
