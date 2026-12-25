import { useState } from "react";
import { api } from "./api.ts";
import { useSession } from "./session.tsx";

const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

const bytes = (base64: string): Uint8Array<ArrayBuffer> => {
  const raw = atob(base64.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
};

/** Push alerts for wickets, for the game being watched. */
export function WicketAlerts({ matchId, round }: { matchId: string; round: number }) {
  const { user, askToLogIn } = useSession();
  const key = `krikbuzz:alerts:${matchId}`;
  const [onFor, setOnFor] = useState(() => Number(localStorage.getItem(key)));
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  if (!supported || import.meta.env.DEV) return null;
  const on = Boolean(user) && onFor === round;

  async function toggle() {
    if (!user) return askToLogIn("You need an account to get wicket alerts.");
    setBusy(true);
    setNote("");
    try {
      if (on) {
        await api.unsubscribe(matchId);
        localStorage.removeItem(key);
        setOnFor(0);
        return;
      }
      if ((await Notification.requestPermission()) !== "granted") {
        setNote("Notifications are blocked for this site. Allow them in your browser settings first.");
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      const { publicKey } = await api.pushKey();
      const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(publicKey) }));
      const done = await api.subscribe(matchId, sub.toJSON());
      localStorage.setItem(key, String(done.round));
      setOnFor(done.round);
    } catch (err) {
      setNote(err instanceof DOMException ? "This browser couldn't turn on alerts." : (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="alerts">
      <button aria-pressed={on} disabled={busy} onClick={toggle}>{on ? "Wicket alerts on for this game" : "Alert me when a wicket falls"}</button>
      {note && <p className="error" role="alert">{note}</p>}
    </div>
  );
}
