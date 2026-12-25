import type { Ball, ChatMessage, Commentary, InningsSummary, LeaderboardRow, MatchSummary, Prediction, User } from "../../shared/types.ts";

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code = "") {
    super(message);
  }
}

const TOKEN = "krikbuzz:token";
export const token = {
  get: () => localStorage.getItem(TOKEN),
  set: (t: string | null) => (t ? localStorage.setItem(TOKEN, t) : localStorage.removeItem(TOKEN)),
};

let onExpired = () => {};
export const whenExpired = (fn: () => void) => void (onExpired = fn);

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const t = token.get();
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: { ...(body !== undefined && { "content-type": "application/json" }), ...(t && { authorization: `Bearer ${t}` }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiError("You're offline. Check your connection and try again.", 0);
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && t && data?.code === "bad_token") onExpired();
    throw new ApiError(data?.error ?? "Something broke on our side. Try again.", res.status, data?.code);
  }
  return data as T;
}

export interface Session {
  token: string;
  user: User;
}

export const api = {
  signup: (b: { email: string; password: string; name: string }) => call<Session>("POST", "/auth/signup", b),
  login: (b: { email: string; password: string }) => call<Session>("POST", "/auth/login", b),
  me: () => call<{ user: User }>("GET", "/auth/me"),
  matches: () => call<{ matches: MatchSummary[] }>("GET", "/matches"),
  match: (id: string) => call<{ match: MatchSummary; summaries: InningsSummary[]; viewers: number }>("GET", `/matches/${id}`),
  balls: (id: string, since: number) => call<{ balls: Ball[]; commentary: Commentary[] }>("GET", `/matches/${id}/balls?since=${since}`),
  chat: (id: string) => call<{ messages: ChatMessage[] }>("GET", `/matches/${id}/chat`),
  say: (id: string, text: string) => call<{ message: ChatMessage }>("POST", `/matches/${id}/chat`, { text }),
  unsay: (id: string, message: number) => call("DELETE", `/matches/${id}/chat/${message}`),
  predict: (id: string, b: { innings: number; over: number; bucket: string }) => call<{ prediction: Prediction }>("POST", `/matches/${id}/predictions`, b),
  predictions: (id: string) => call<{ predictions: Prediction[] }>("GET", `/matches/${id}/predictions`),
  leaderboard: (id: string) => call<{ leaderboard: LeaderboardRow[] }>("GET", `/matches/${id}/leaderboard`),
  ask: (id: string, question: string) => call<{ answer: string; answered: boolean }>("POST", `/matches/${id}/ask`, { question }),
  simulate: (id: string, action: "start" | "stop") => call("POST", `/matches/${id}/simulate`, { action }),
  pushKey: () => call<{ publicKey: string }>("GET", "/push/key"),
  subscribe: (id: string, sub: PushSubscriptionJSON) => call<{ round: number }>("POST", `/matches/${id}/push`, sub),
  unsubscribe: (id: string) => call("DELETE", `/matches/${id}/push`),
};
