import * as webpush from "web-push";
import type { Ball, User } from "../../shared/types.ts";
import { settingOr, type Db } from "./db.ts";
import { HttpError } from "./errors.ts";
import type { LiveMatch } from "./matches.ts";

// The server posts to whatever address a browser hands it, so only real push services are allowed.
const SERVICES = /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.push\.apple\.com|[a-z0-9.-]+\.notify\.windows\.com)$/;

export class Push {
  publicKey = "";

  constructor(private readonly db: Db) {}

  async init(): Promise<void> {
    const stored = await settingOr(this.db, "vapid", () => JSON.stringify(webpush.generateVAPIDKeys()));
    const keys = JSON.parse(stored) as { publicKey: string; privateKey: string };
    this.publicKey = keys.publicKey;
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || "mailto:push@krikbuzz.example", keys.publicKey, keys.privateKey);
  }

  /** Alerts are for the round being watched. Without that, the endless demo would buzz a phone all night. */
  async subscribe(match: LiveMatch, user: User, body: Record<string, any>): Promise<{ round: number }> {
    const { endpoint, keys } = body;
    let host = "";
    try {
      const url = new URL(endpoint);
      if (url.protocol === "https:" && !url.port) host = url.hostname;
    } catch {
      // Falls through to the check below.
    }
    if (!SERVICES.test(host) || typeof keys?.p256dh !== "string" || typeof keys?.auth !== "string") {
      throw new HttpError(400, "invalid_subscription", "This browser's push subscription isn't supported.");
    }
    await this.db.query(
      `insert into push_subscriptions (endpoint, match_id, round, user_id, p256dh, auth) values ($1, $2, $3, $4, $5, $6)
       on conflict (endpoint, match_id) do update set round = excluded.round, user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`,
      [endpoint, match.id, match.round, user.id, keys.p256dh, keys.auth],
    );
    return { round: match.round };
  }

  async unsubscribe(match: LiveMatch, user: User): Promise<void> {
    await this.db.query("delete from push_subscriptions where match_id = $1 and user_id = $2", [match.id, user.id]);
  }

  async wicket(match: LiveMatch, ball: Ball): Promise<void> {
    const subs = await this.db.query("select * from push_subscriptions where match_id = $1 and round = $2", [match.id, ball.round]);
    const payload = JSON.stringify({
      title: `Wicket! ${ball.wicket!.playerOut} is out`,
      body: `${ball.battingTeam} ${ball.score.runs}/${ball.score.wickets} after ${ball.score.overs} overs. Bowler: ${ball.bowler}.`,
      tag: `wicket-${match.id}`,
      url: `/?match=${match.id}`,
    });
    await Promise.all(subs.map(async (s) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 60, timeout: 5000 });
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) await this.db.query("delete from push_subscriptions where endpoint = $1", [s.endpoint]);
        else console.error("[push] not delivered:", status ?? (err as Error).message);
      }
    }));
    await this.db.query("delete from push_subscriptions where match_id = $1 and round < $2", [match.id, ball.round]);
  }
}
