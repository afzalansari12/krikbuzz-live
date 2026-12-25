import { randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { jwtVerify, SignJWT } from "jose";
import type { User } from "../../shared/types.ts";
import type { Db } from "./db.ts";
import { HttpError } from "./errors.ts";

const KEY_BYTES = 32;
const COST = { N: 16384, r: 8, p: 1 };

const derive = (password: string, salt: Buffer): Promise<Buffer> =>
  new Promise((resolve, reject) =>
    scrypt(password.normalize("NFKC"), salt, KEY_BYTES, COST, (err, key) => (err ? reject(err) : resolve(key))),
  );

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString("base64")}:${(await derive(password, salt)).toString("base64")}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, key] = stored.split(":").map((x) => Buffer.from(x, "base64")) as [Buffer, Buffer];
  return timingSafeEqual(await derive(password, salt), key);
}

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class Auth {
  private readonly key: Uint8Array;
  // Checked when an email is unknown, so a login takes as long either way.
  private readonly decoy = hashPassword(randomUUID());

  constructor(private readonly db: Db, secret: string) {
    this.key = new TextEncoder().encode(secret);
  }

  async signup(body: Record<string, unknown>): Promise<{ token: string; user: User }> {
    const email = text(body.email).toLowerCase();
    const name = text(body.name);
    const password = typeof body.password === "string" ? body.password : "";
    if (!EMAIL.test(email) || email.length > 254) throw new HttpError(400, "invalid_email", "Enter a valid email address.");
    if (!name || name.length > 40) throw new HttpError(400, "invalid_name", "Enter a name of up to 40 characters.");
    if (password.length < 6 || password.length > 200) {
      throw new HttpError(400, "invalid_password", "Use a password of at least 6 characters.");
    }
    // Any "role" in the request is ignored. New accounts are always fans.
    const [user] = await this.db.query<User>(
      `insert into users (id, email, name, password_hash) values ($1, $2, $3, $4)
       on conflict (email) do nothing returning id, email, name, role`,
      [randomUUID(), email, name, await hashPassword(password)],
    );
    if (!user) throw new HttpError(409, "email_taken", "That email already has an account. Log in instead.");
    return { token: await this.sign(user), user };
  }

  async login(body: Record<string, unknown>): Promise<{ token: string; user: User }> {
    const email = text(body.email).toLowerCase();
    const password = typeof body.password === "string" ? body.password.slice(0, 200) : "";
    if (!email || !password) throw new HttpError(400, "missing_fields", "Enter your email and password.");
    const [row] = await this.db.query<User & { password_hash: string }>(
      "select id, email, name, role, password_hash from users where email = $1",
      [email],
    );
    const ok = await verifyPassword(password, row?.password_hash ?? (await this.decoy));
    if (!row || !ok) throw new HttpError(401, "bad_credentials", "Email or password is wrong.");
    const user: User = { id: row.id, email: row.email, name: row.name, role: row.role };
    return { token: await this.sign(user), user };
  }

  /** The role comes from the database on every request, never from the token. */
  async userFor(header: string | undefined): Promise<User> {
    const token = /^Bearer (.+)$/i.exec(header ?? "")?.[1];
    if (!token) throw new HttpError(401, "unauthenticated", "Log in to do that.");
    let id: string | undefined;
    try {
      id = (await jwtVerify(token, this.key, { algorithms: ["HS256"] })).payload.sub;
    } catch {
      throw new HttpError(401, "bad_token", "Your session has ended. Log in again.");
    }
    const [user] = await this.db.query<User>("select id, email, name, role from users where id = $1", [id]);
    if (!user) throw new HttpError(401, "bad_token", "Your session has ended. Log in again.");
    return user;
  }

  /** Creates the admin from ADMIN_EMAIL and ADMIN_PASSWORD, or updates it to match them. */
  async ensureAdmin(email: string, password: string): Promise<void> {
    await this.db.query(
      `insert into users (id, email, name, password_hash, role) values ($1, $2, 'Match admin', $3, 'admin')
       on conflict (email) do update set role = 'admin', password_hash = excluded.password_hash`,
      [randomUUID(), email, await hashPassword(password)],
    );
  }

  private sign(user: User): Promise<string> {
    return new SignJWT().setProtectedHeader({ alg: "HS256" }).setSubject(user.id).setIssuedAt().setExpirationTime("7d").sign(this.key);
  }
}
