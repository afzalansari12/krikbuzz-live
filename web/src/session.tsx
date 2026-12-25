import { createContext, use, useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { User } from "../../shared/types.ts";
import { api, token, whenExpired } from "./api.ts";

interface SessionValue {
  user: User | null;
  /** Opens the log-in box. */
  askToLogIn: (why?: string) => void;
  logOut: () => void;
}
const Context = createContext<SessionValue>(null!);
export const useSession = () => use(Context);

const SAVED = "krikbuzz:user";

export function SessionProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(() => (token.get() ? JSON.parse(localStorage.getItem(SAVED) ?? "null") : null));
  const [why, setWhy] = useState<string | null>(null);

  const keep = useCallback((u: User | null, t?: string | null) => {
    if (t !== undefined) token.set(t);
    if (u) localStorage.setItem(SAVED, JSON.stringify(u));
    else localStorage.removeItem(SAVED);
    setUser(u);
  }, []);

  useEffect(() => {
    whenExpired(() => {
      keep(null, null);
      setWhy("Your session has ended. Log in again to carry on.");
    });
    if (token.get()) api.me().then((r) => keep(r.user)).catch(() => {});
  }, [keep]);

  return (
    <Context value={{ user, askToLogIn: (reason = "") => setWhy(reason), logOut: () => keep(null, null) }}>
      {children}
      {why !== null && <LogIn why={why} onDone={(u, t) => { keep(u, t); setWhy(null); }} onClose={() => setWhy(null)} />}
    </Context>
  );
}

function LogIn({ why, onDone, onClose }: { why: string; onDone: (u: User, t: string) => void; onClose: () => void }) {
  const box = useRef<HTMLDialogElement>(null);
  const [joining, setJoining] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => box.current!.showModal(), []);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    setBusy(true);
    setError("");
    try {
      const s = joining
        ? await api.signup({ email: f.email!, password: f.password!, name: f.name! })
        : await api.login({ email: f.email!, password: f.password! });
      onDone(s.user, s.token);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <dialog ref={box} className="login" aria-labelledby="login-title" onClose={onClose} onClick={(e) => e.target === box.current && onClose()}>
      <form onSubmit={submit}>
        <h2 id="login-title">{joining ? "Create an account" : "Log in"}</h2>
        {why && <p className="muted">{why}</p>}
        {joining && (
          <label>
            Name shown to other fans
            <input name="name" required maxLength={40} autoComplete="nickname" autoFocus />
          </label>
        )}
        <label>
          Email
          <input name="email" type="email" required autoComplete="email" autoFocus={!joining} />
        </label>
        <label>
          Password
          <input name="password" type="password" required minLength={joining ? 6 : 1} autoComplete={joining ? "new-password" : "current-password"} />
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={busy}>{busy ? "One moment" : joining ? "Create account" : "Log in"}</button>
        <button type="button" className="link" onClick={() => { setJoining(!joining); setError(""); }}>
          {joining ? "I already have an account" : "I need an account"}
        </button>
        <button type="button" className="close" aria-label="Close" onClick={onClose}>×</button>
      </form>
    </dialog>
  );
}
