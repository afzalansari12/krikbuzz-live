import { useEffect, useRef, useState } from "react";
import { currentInnings, formatOvers, plural } from "../../shared/scoring.ts";
import type { MatchSummary } from "../../shared/types.ts";
import { api } from "./api.ts";
import { Ask } from "./Ask.tsx";
import { Chat } from "./Chat.tsx";
import { useFeed, type Feed, type Snapshot } from "./feed.ts";
import { Live } from "./Live.tsx";
import { PredictCard, PredictPanel, usePredictions } from "./Predict.tsx";
import { BallMark, mark, Scoreboard } from "./Scoreboard.tsx";
import { Scorecard } from "./Scorecard.tsx";
import { SessionProvider, useSession } from "./session.tsx";

type Tab = "live" | "card" | "predict" | "chat" | "ask";
const TABS: [Tab, string][] = [["live", "Live"], ["card", "Scorecard"], ["predict", "Predict"], ["chat", "Chat"], ["ask", "Ask"]];
const isLeft = (t: Tab) => t === "live" || t === "card";

const ICONS: Record<Tab, string> = {
  live: "M12 12h.01M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.6 5.6a9 9 0 0 0 0 12.8M18.4 5.6a9 9 0 0 1 0 12.8",
  card: "M4 5h16v14H4zM4 10h16M10 10v9",
  predict: "M4 20V11M10 20V4M16 20v-7M21 20H3",
  chat: "M4 5h16v11H10l-5 4v-4H4z",
  ask: "M9 9a3 3 0 1 1 4 2.8c-.7.3-1 .8-1 1.7M12 17.5h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z",
};

function useWide(): boolean {
  const [wide, setWide] = useState(() => matchMedia("(min-width: 960px)").matches);
  useEffect(() => {
    const q = matchMedia("(min-width: 960px)");
    const on = () => setWide(q.matches);
    q.addEventListener("change", on);
    return () => q.removeEventListener("change", on);
  }, []);
  return wide;
}

export const App = () => <SessionProvider><Match /></SessionProvider>;

function Match() {
  const [matchId, setMatchId] = useState(() => new URLSearchParams(location.search).get("match") || "demo");
  const { feed, snap } = useFeed(matchId);

  function go(id: string) {
    history.replaceState(null, "", id === "demo" ? "/" : `/?match=${encodeURIComponent(id)}`);
    setMatchId(id);
  }

  return (
    <>
      <Header matchId={matchId} onMatch={go} snap={snap} />
      {!feed || !snap || snap.phase === "loading" ? <Loading />
        : snap.phase === "error" ? (
          <main className="problem">
            <h2>The match didn't load</h2>
            <p>{snap.error}</p>
            <button className="primary" onClick={() => feed.load()}>Try again</button>
            {matchId !== "demo" && <button className="link" onClick={() => go("demo")}>Go to the live demo match</button>}
          </main>
        ) : <Centre key={matchId} feed={feed} snap={snap} />}
    </>
  );
}

function Header({ matchId, onMatch, snap }: { matchId: string; onMatch: (id: string) => void; snap: Snapshot | null }) {
  const { user, askToLogIn, logOut } = useSession();
  const [matches, setMatches] = useState<MatchSummary[]>([]);
  const [error, setError] = useState("");
  useEffect(() => void api.matches().then((r) => setMatches(r.matches)).catch(() => {}), [matchId]);
  const running = snap?.status === "live";

  async function simulate() {
    setError("");
    try {
      await api.simulate(matchId, running ? "stop" : "start");
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <header>
      <div className="bar">
        <h1>Krikbuzz</h1>
        <label className="sr" htmlFor="match">Match</label>
        <select id="match" value={matchId} onChange={(e) => onMatch(e.target.value)}>
          {!matches.some((m) => m.id === matchId) && <option value={matchId}>{snap?.setup ? label(snap.setup) : "Match"}</option>}
          {matches.map((m) => <option key={m.id} value={m.id}>{label(m)}</option>)}
        </select>
        {user ? <button className="quiet" onClick={logOut} title={`Logged in as ${user.name}`}>Log out</button>
          : <button className="quiet" onClick={() => askToLogIn()}>Log in</button>}
      </div>
      {user?.role === "admin" && matchId !== "demo" && snap?.phase === "ready" && (
        <div className="admin">
          <span>{running ? "The simulator is bowling this match." : "This match isn't running."}</span>
          <button onClick={simulate}>{running ? "Pause" : "Start"}</button>
          {error && <span role="alert">{error}</span>}
        </div>
      )}
    </header>
  );
}
const label = (m: { teams: { short: string }[]; title: string }) => `${m.teams[0]!.short} v ${m.teams[1]!.short}, ${m.title.toLowerCase()}`;

function Status({ snap }: { snap: Snapshot }) {
  const ago = snap.savedAt && Math.round((Date.now() - snap.savedAt) / 60_000);
  const [kind, text] =
    snap.link === "offline" ? ["off", ago ? `Offline. This score is from ${plural(ago, "minute")} ago.` : "Offline. You'll get every missed ball when you're back."]
    : snap.link === "reconnecting" ? ["off", "Reconnecting. You'll get every missed ball."]
    : snap.link === "connecting" ? ["off", "Connecting"]
    : snap.status === "live" ? ["on", `Live, ${plural(snap.viewers, "fan")} watching`]
    : snap.status === "completed" ? ["", "Match over"]
    : ["", snap.lastBall ? "Paused" : "Not started"];
  return <p className={`status ${kind}`} role="status">{text}</p>;
}

/** Reads out only the balls worth stopping for: a ball every few seconds would drown everything else. */
function Announcer({ snap }: { snap: Snapshot }) {
  const b = snap.lastBall;
  const said = useRef("");
  if (b && (b.wicket || b.runsBat >= 4 || b.overEnd)) {
    const what = b.wicket ? `Wicket. ${b.wicket.playerOut} is out.` : b.runsBat >= 4 ? `${mark(b).label} to ${b.batter}.` : `End of over ${b.over}.`;
    said.current = `${what} ${b.battingTeam} ${b.score.runs} for ${b.score.wickets}.`;
  }
  return <div className="sr" aria-live="polite">{said.current}</div>;
}

/** The score in one line, for when the full board is out of sight. */
function Mini({ snap, shown }: { snap: Snapshot; shown: boolean }) {
  const inn = currentInnings(snap.state!);
  return (
    <div className="mini" hidden={!shown}>
      <b>{inn.batting.short} {inn.runs}/{inn.wickets}</b>
      <span>{formatOvers(inn.legalBalls)} overs</span>
      {snap.link !== "live" && <span className="late">{snap.link === "offline" ? "Offline" : "Reconnecting"}</span>}
      <ol aria-label="Latest balls">{inn.overs.at(-1)?.balls.slice(-6).map((b) => <li key={b.seq}><BallMark ball={b} /></li>)}</ol>
    </div>
  );
}

function Centre({ feed, snap }: { feed: Feed; snap: Snapshot }) {
  const wide = useWide();
  const [tab, setTab] = useState<Tab>("live");
  const [left, setLeft] = useState<Tab>("live");
  const [right, setRight] = useState<Tab>("predict");
  const p = usePredictions(feed, snap);
  const board = useRef<HTMLDivElement>(null);
  const [boardGone, setBoardGone] = useState(false);
  useEffect(() => {
    if (!board.current) return;
    const seen = new IntersectionObserver(([e]) => setBoardGone(!e!.isIntersecting));
    seen.observe(board.current);
    return () => seen.disconnect();
  }, [tab, wide]);

  function open(t: Tab) {
    setTab(t);
    if (isLeft(t)) setLeft(t);
    else setRight(t);
    if (!wide) window.scrollTo({ top: 0 });
  }
  const panel = (t: Tab) => {
    switch (t) {
      case "live": return <>{!wide && <PredictCard p={p} snap={snap} />}<Live snap={snap} matchId={feed.matchId} /></>;
      case "card": return <Scorecard snap={snap} />;
      case "predict": return <PredictPanel p={p} snap={snap} />;
      case "chat": return <Chat feed={feed} snap={snap} />;
      case "ask": return <Ask matchId={feed.matchId} />;
    }
  };
  const nav = (tabs: typeof TABS, current: Tab, name: string) => (
    <nav aria-label={name}>
      {tabs.map(([t, text]) => (
        <button key={t} aria-current={t === current ? "page" : undefined} onClick={() => open(t)}>
          <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d={ICONS[t]} /></svg>
          {text}
        </button>
      ))}
    </nav>
  );

  return (
    <div className="centre">
      <Announcer snap={snap} />
      {(wide || (tab !== "chat" && tab !== "ask")) && (
        <div className="top" ref={board}>
          <Status snap={snap} />
          <Scoreboard snap={snap} />
        </div>
      )}
      {!wide && <Mini snap={snap} shown={boardGone || tab === "chat" || tab === "ask"} />}
      {wide ? (
        <main className="columns">
          <div>{nav(TABS.filter(([t]) => isLeft(t)), left, "Match")}<div className="panel">{panel(left)}</div></div>
          <div>{nav(TABS.filter(([t]) => !isLeft(t)), right, "Join in")}<div className="panel">{panel(right)}</div></div>
        </main>
      ) : (
        <>
          <main className={`panel on-${tab}`}>{panel(tab)}</main>
          {nav(TABS, tab, "Match sections")}
        </>
      )}
    </div>
  );
}

const Loading = () => (
  <main className="centre" aria-busy="true">
    <p className="status off" role="status">Loading the match</p>
    <div className="board skeleton" />
    <div className="panel"><div className="bone" /><div className="bone" /><div className="bone" /></div>
  </main>
);
