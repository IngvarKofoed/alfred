/**
 * Messages an agent or the backend posts into the conversation on its own, and the Web Push
 * that announces them (docs/specs/2026-12-22-scheduled-tasks.md).
 */
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { generateVAPIDKeys, sendNotification, type WebPushError } from 'web-push';
import { db } from './db/client.js';
import { leases } from './browser/lease.js';
import { type Agent, messages, pushSubscriptions, settings, type Message } from './db/schema.js';

type Vapid = { subject: string; publicKey: string; privateKey: string };
type KeyPair = { publicKey: string; privateKey: string };

const FALLBACK_SUBJECT = 'mailto:alfred@example.com';

/** Keys set in .env win; otherwise the pair Alfred made on first use, kept in `settings`. */
function envKeys(): KeyPair | undefined {
  const publicKey = process.env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = process.env.VAPID_PRIVATE_KEY?.trim();
  return publicKey && privateKey ? { publicKey, privateKey } : undefined;
}

async function readSetting<T>(key: string): Promise<T | undefined> {
  const [row] = await db.select().from(settings).where(eq(settings.key, key));
  return row?.value as T | undefined;
}

let keysPromise: Promise<KeyPair> | undefined;

/**
 * The VAPID key pair. Made once and stored, because every device subscribes with this key: a new
 * key would silently cut off every subscribed device. Two backends racing on an empty table both
 * end up with whichever pair was inserted first.
 */
function vapidKeys(): Promise<KeyPair> {
  keysPromise ??= (async () => {
    const fromEnv = envKeys();
    if (fromEnv) return fromEnv;
    const stored = await readSetting<KeyPair>('vapid');
    if (stored) return stored;
    const made = generateVAPIDKeys();
    await db.insert(settings).values({ key: 'vapid', value: made }).onConflictDoNothing();
    return (await readSetting<KeyPair>('vapid')) ?? made;
  })().catch((err) => {
    keysPromise = undefined;
    throw err;
  });
  return keysPromise;
}

/**
 * The subject push services may contact: VAPID_SUBJECT, else the https origin of the page that
 * subscribed (Apple rejects placeholder addresses), else a fallback.
 */
async function vapid(): Promise<Vapid> {
  const keys = await vapidKeys();
  const subject =
    process.env.VAPID_SUBJECT?.trim() || (await readSetting<string>('vapidSubject')) || FALLBACK_SUBJECT;
  return { subject, ...keys };
}

/** The VAPID public key devices subscribe with. */
export async function pushPublicKey(): Promise<string> {
  return (await vapidKeys()).publicKey;
}

export type NotifyOptions = {
  message: string;
  taskId?: string | null;
  /** A backend notice: stored with no provider/model, shown as a notice. */
  system?: boolean;
  /** For agent messages: the provider/model/level that produced it. */
  produced?: { provider: string; model: string; level: string };
  log?: (err: unknown, msg: string) => void;
};

/** Posts a message into the agent's conversation and sends it as a push notification. */
export async function notify(agent: Pick<Agent, 'id' | 'name'>, opts: NotifyOptions): Promise<Message> {
  const [saved] = await db
    .insert(messages)
    .values({
      id: randomUUID(),
      agentId: agent.id,
      role: 'assistant',
      content: opts.message,
      taskId: opts.taskId ?? null,
      ...(opts.system ? {} : (opts.produced ?? {})),
    })
    .returning();
  void sendPush({ title: agent.name, body: opts.message.slice(0, 200), url: `/#/a/${agent.id}` }).catch((err) =>
    opts.log?.(err, 'push failed'),
  );
  return saved!;
}

export type PushPayload = { title: string; body: string; url: string; badgeCount?: number };

/** An agent has an assistant message newer than when its chat was last seen. */
export const unreadSql = sql<boolean>`exists (select 1 from messages m where m.agent_id = agents.id
  and m.role = 'assistant' and (agents.seen_at is null or m.created_at > agents.seen_at))`;

/** The app icon badge: agents with unread messages, pending approvals, and open takeover requests. */
export async function badgeCount(): Promise<number> {
  const [row] = await db
    .select({
      unread: sql<number>`(select count(*) from agents where ${unreadSql})::int`,
      pending: sql<number>`(select count(*) from approvals where status = 'pending')::int`,
    })
    .from(sql`(select 1) as one`);
  return Number(row?.unread ?? 0) + Number(row?.pending ?? 0) + leases.current.takeoverRequests().length;
}

/** Tests replace the count to make it fail. */
export const badgeOverride: { fn?: () => Promise<number> } = {};

/** Tests replace sending with a recorder. */
export const pushOverride: { fn?: (payload: PushPayload) => Promise<void> } = {};

/** Sends a payload to every subscribed device; drops subscriptions the push service no longer knows. */
export async function sendPush(base: PushPayload): Promise<void> {
  // A missing number is better than a missing push, so a failed count is left out.
  let payload = base;
  try {
    payload = { ...base, badgeCount: await (badgeOverride.fn ?? badgeCount)() };
  } catch {
    // the service worker leaves the badge alone
  }
  if (pushOverride.fn) return pushOverride.fn(payload);
  const subs = await db.select().from(pushSubscriptions);
  if (subs.length === 0) return;
  const vapidDetails = await vapid();
  const body = JSON.stringify(payload);
  await Promise.all(
    subs.map(async (sub) => {
      try {
        await sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, body, {
          vapidDetails,
          TTL: 24 * 60 * 60,
        });
      } catch (err) {
        const status = (err as WebPushError).statusCode;
        if (status === 404 || status === 410) {
          await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, sub.endpoint));
        } else {
          throw err;
        }
      }
    }),
  );
}

export async function saveSubscription(
  sub: { endpoint: string; keys: { p256dh: string; auth: string } },
  origin?: string,
): Promise<void> {
  if (origin?.startsWith('https://')) {
    await db
      .insert(settings)
      .values({ key: 'vapidSubject', value: origin })
      .onConflictDoUpdate({ target: settings.key, set: { value: origin, updatedAt: new Date() } });
  }
  await db
    .insert(pushSubscriptions)
    .values({ endpoint: sub.endpoint, keys: sub.keys })
    .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: { keys: sub.keys } });
}

export async function deleteSubscription(endpoint: string): Promise<void> {
  await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint));
}
