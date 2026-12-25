import { mkdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

export type Row = Record<string, any>;
export interface Queryable {
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Db extends Queryable {
  tx<T>(work: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const SCHEMA = `
create table if not exists settings (key text primary key, value text not null);

create table if not exists users (
  id text primary key,
  email text not null unique,
  name text not null,
  password_hash text not null,
  role text not null default 'fan' check (role in ('fan', 'admin')),
  created_at timestamptz not null default now()
);

create table if not exists matches (
  id text primary key,
  status text not null default 'scheduled' check (status in ('scheduled', 'live', 'completed')),
  round integer not null default 1,
  last_seq integer not null default 0,
  round_start_seq integer not null default 0,
  interval_ms integer not null,
  -- The next over open for predictions. Moves in the same transaction as the ball that starts an over.
  next_round integer default 1,
  next_innings integer default 1,
  next_over integer default 1,
  -- Which server is bowling this match, and until when. See runner.ts.
  sim_owner text,
  sim_until bigint not null default 0
);

create table if not exists balls (
  match_id text not null references matches(id),
  seq integer not null,
  round integer not null,
  innings integer not null,
  over_no integer not null,
  ball_no integer not null,
  legal boolean not null,
  batter text not null,
  bowler text not null,
  runs_bat integer not null,
  extras integer not null,
  extra_type text,
  wicket_kind text,
  body jsonb not null,
  ts bigint not null,
  primary key (match_id, seq)
);
create index if not exists balls_round on balls (match_id, round, seq);

create table if not exists commentary (
  match_id text not null,
  ball_seq integer not null,
  text text not null,
  source text not null check (source in ('ai', 'template')),
  primary key (match_id, ball_seq),
  foreign key (match_id, ball_seq) references balls (match_id, seq) on delete cascade
);

create table if not exists innings_summaries (
  match_id text not null references matches(id),
  round integer not null,
  innings integer not null,
  headline text not null,
  highlights jsonb not null,
  source text not null,
  primary key (match_id, round, innings)
);

create table if not exists predictions (
  id bigserial primary key,
  match_id text not null references matches(id),
  round integer not null,
  innings integer not null,
  over_no integer not null,
  user_id text not null references users(id),
  bucket text not null check (bucket in ('0-5', '6-10', '11+')),
  status text not null default 'pending' check (status in ('pending', 'scored', 'void')),
  over_runs integer,
  points integer,
  created_at timestamptz not null default now(),
  unique (match_id, user_id, round, innings, over_no)
);
create index if not exists predictions_over on predictions (match_id, round, innings, over_no);

create table if not exists chat_messages (
  id bigserial primary key,
  match_id text not null references matches(id),
  user_id text not null references users(id),
  text text not null,
  ts bigint not null
);
create index if not exists chat_recent on chat_messages (match_id, id desc);

create table if not exists push_subscriptions (
  endpoint text not null,
  match_id text not null references matches(id),
  round integer not null,
  user_id text not null references users(id),
  p256dh text not null,
  auth text not null,
  primary key (endpoint, match_id)
);
`;

async function connectPostgres(url: string): Promise<Db> {
  const pool = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 10_000 });
  // An idle connection that drops must not take the process down. The pool replaces it.
  pool.on("error", (err) => console.error("[db] idle connection lost:", err.message));
  const wrap = (c: pg.Pool | pg.PoolClient): Queryable => ({
    query: async <T extends Row>(sql: string, params: unknown[] = []) => (await c.query(sql, params)).rows as T[],
  });
  const db: Db = {
    ...wrap(pool),
    async tx(work) {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query("begin");
        const out = await work(wrap(client));
        await client.query("commit");
        return out;
      } catch (err) {
        await client.query("rollback").catch((e: Error) => (broken = e));
        throw err;
      } finally {
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
  // Two servers may start together, and "create if not exists" can still collide.
  await db.tx(async (q) => {
    await q.query("select pg_advisory_xact_lock(712025)");
    await q.query(SCHEMA);
  });
  return db;
}

async function openEmbedded(dir: string): Promise<Db> {
  if (dir !== "memory://") mkdirSync(dir, { recursive: true });
  const lite = await PGlite.create(dir);
  await lite.exec(SCHEMA);
  const wrap = (c: Pick<PGlite, "query">): Queryable => ({
    query: async <T extends Row>(sql: string, params: unknown[] = []) => (await c.query(sql, params)).rows as T[],
  });
  return {
    ...wrap(lite),
    tx: (work) => lite.transaction((t) => work(wrap(t as unknown as PGlite))),
    close: () => lite.close(),
  };
}

export const openDb = (url: string | null, dataDir: string): Promise<Db> =>
  url ? connectPostgres(url) : openEmbedded(dataDir);

/** Reads a setting, creating it on first use. Safe when two servers race. */
export async function settingOr(db: Db, key: string, create: () => string): Promise<string> {
  await db.query("insert into settings (key, value) select $1, $2 where not exists (select 1 from settings where key = $1) on conflict do nothing", [key, create()]);
  return (await db.query<{ value: string }>("select value from settings where key = $1", [key]))[0]!.value;
}
