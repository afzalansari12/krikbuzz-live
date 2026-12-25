import { useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "./api.ts";
import { useSession } from "./session.tsx";

const EXAMPLES = ["Who is the top scorer?", "What was the last wicket?", "Who has the best bowling figures?", "How many extras so far?"];

interface Turn {
  id: number;
  question: string;
  answer: string | null;
  failed?: boolean;
}

// Not in TypeScript's DOM types yet, and still prefixed in Chrome and Safari.
interface Recognition {
  lang: string;
  onresult: (e: { results: { transcript: string }[][] }) => void;
  onerror: (e: { error: string }) => void;
  onend: () => void;
  start(): void;
  abort(): void;
}
const Recognizer = ((window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition) as (new () => Recognition) | undefined;

export function Ask({ matchId }: { matchId: string }) {
  const { user, askToLogIn } = useSession();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState("");
  const [listening, setListening] = useState(false);
  const [note, setNote] = useState("");
  const mic = useRef<Recognition | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const busy = turns.at(-1)?.answer === null;

  useEffect(() => () => {
    mic.current?.abort();
    window.speechSynthesis?.cancel();
  }, []);
  useEffect(() => {
    if (turns.length) end.current?.scrollIntoView({ block: "nearest" });
  }, [turns]);

  async function send(question: string, aloud = false) {
    if (!user) return askToLogIn("You need an account to ask about the match.");
    if (!question.trim() || busy) return;
    const id = Date.now();
    setTurns((t) => [...t.slice(-9), { id, question: question.trim(), answer: null }]);
    setText("");
    setNote("");
    const settle = (answer: string, failed = false) => setTurns((t) => t.map((x) => (x.id === id ? { ...x, answer, failed } : x)));
    try {
      const { answer } = await api.ask(matchId, question);
      settle(answer);
      // A question asked by voice gets its answer by voice.
      if (aloud && window.speechSynthesis) {
        const speech = new SpeechSynthesisUtterance(answer);
        speech.lang = "en-IN";
        window.speechSynthesis.speak(speech);
      }
    } catch (err) {
      settle((err as Error).message, true);
    }
  }

  function listen() {
    if (listening) return mic.current?.abort();
    if (!user) return askToLogIn("You need an account to ask about the match.");
    const r = new Recognizer!();
    mic.current = r;
    r.lang = "en-IN";
    r.onresult = (e) => void send(e.results[0]![0]!.transcript, true);
    r.onerror = (e) => {
      if (e.error === "not-allowed") setNote("The microphone is blocked for this site. Allow it in your browser settings, or type your question.");
      else if (e.error !== "aborted") setNote("I didn't catch that. Try again, or type your question.");
    };
    r.onend = () => setListening(false);
    window.speechSynthesis?.cancel();
    setNote("");
    setListening(true);
    r.start();
  }

  return (
    <div className="ask">
      <div className="turns" aria-live="polite">
        {!turns.length && (
          <div className="empty">
            <h3>Ask about this match</h3>
            <p>Answers come from the stored balls. If they don't hold the answer, you'll be told so.</p>
          </div>
        )}
        {turns.map((t) => (
          <div key={t.id} className="turn">
            <p className="q">{t.question}</p>
            <p className={t.failed ? "a error" : "a"}>{t.answer ?? "Looking through the balls"}</p>
          </div>
        ))}
        <div ref={end} />
      </div>
      <div className="examples">
        {EXAMPLES.map((q) => <button key={q} disabled={busy} onClick={() => send(q)}>{q}</button>)}
      </div>
      <form className="compose" onSubmit={(e: FormEvent) => { e.preventDefault(); void send(text); }}>
        {note && <p className="error" role="alert">{note}</p>}
        <label className="sr" htmlFor="ask-text">Your question</label>
        <input id="ask-text" value={text} onChange={(e) => setText(e.target.value)} maxLength={300} placeholder={listening ? "Listening" : "Ask a question"} autoComplete="off" enterKeyHint="send" />
        {Recognizer && (
          <button type="button" className="mic" aria-pressed={listening} aria-label={listening ? "Stop listening" : "Ask by voice"} onClick={listen}>
            <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></svg>
          </button>
        )}
        <button className="primary" disabled={busy || !text.trim()}>Ask</button>
      </form>
    </div>
  );
}
