import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { api } from "./api.ts";
import type { Feed, Snapshot } from "./feed.ts";
import { useSession } from "./session.tsx";

const time = new Intl.DateTimeFormat("en-IN", { hour: "numeric", minute: "2-digit" });

export function Chat({ feed, snap }: { feed: Feed; snap: Snapshot }) {
  const { user, askToLogIn } = useSession();
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const list = useRef<HTMLOListElement>(null);
  const atEnd = useRef(true);

  useLayoutEffect(() => {
    if (atEnd.current && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [snap.chat]);
  useEffect(() => setError(""), [text]);

  async function remove(id: number) {
    try {
      await api.unsay(feed.matchId, id);
      feed.dropChat(id);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function send(e: FormEvent) {
    e.preventDefault();
    if (!user) return askToLogIn("You need an account to chat with other fans.");
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      const { message } = await api.say(feed.matchId, text);
      atEnd.current = true;
      feed.mergeChat([message]);
      setText("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="chat">
      {snap.chat === null ? <p className="empty">Loading the chat</p>
        : snap.chat.length === 0 ? <div className="empty"><h3>No messages yet</h3><p>Say something about the last ball.</p></div>
        : (
          <ol ref={list} role="log" aria-label="Fan chat" tabIndex={0} onScroll={(e) => {
            const el = e.currentTarget;
            atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          }}>
            {snap.chat.map((m) => (
              <li key={m.id} className={m.userId === user?.id ? "mine" : ""}>
                <p><b>{m.name}</b> <time dateTime={new Date(m.ts).toISOString()}>{time.format(m.ts)}</time>
                  {(m.userId === user?.id || user?.role === "admin") && (
                    <button className="remove" aria-label={`Remove message: ${m.text}`} onClick={() => remove(m.id)}>Remove</button>
                  )}
                </p>
                <p>{m.text}</p>
              </li>
            ))}
          </ol>
        )}
      <form className="compose" onSubmit={send}>
        {error && <p className="error" role="alert">{error}</p>}
        <label className="sr" htmlFor="chat-text">Message</label>
        <input id="chat-text" value={text} onChange={(e) => setText(e.target.value)} maxLength={280} placeholder={user ? "Message other fans" : "Log in to join the chat"} autoComplete="off" enterKeyHint="send" />
        <button className="primary" disabled={busy || (Boolean(user) && !text.trim())}>{user ? "Send" : "Log in"}</button>
      </form>
    </div>
  );
}
