/**
 * Messages an agent or the backend posts into the conversation on its own, and the Web Push
 * that announces them (docs/specs/2026-12-22-scheduled-tasks.md).
 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { sendNotification, type WebPushError } from 'web-push';
import { db } from './db/client.js';
import { type Agent, messages, pushSubscriptions, type Message } from './db/schema.js';

const vapid = ((): { subject: string; publicKey: string; privateKey: string } | undefined => {
  const publicKey = process.env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = process.env.VAPID_PRIVATE_KEY?.trim();
  const subject = process.env.VAPID_SUBJECT?.trim();
  return publicKey && privateKey && subject ? { subject, publicKey, privateKey } : undefined;
})();

/** The VAPID public key, or undefined when push is off. */
export function pushPublicKey(): string | undefined {
  return vapid?.publicKey;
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

export type PushPayload = { title: string; body: string; url: string };

/** Sends a payload to every subscribed device; drops subscriptions the push service no longer knows. */
export async function sendPush(payload: PushPayload): Promise<void> {
  if (!vapid) return;
  const subs = await db.select().from(pushSubscriptions);
  const body = JSON.stringify(payload);
  await Promise.all(
    subs.map(async (sub) => {
      try {
        await sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, body, {
          vapidDetails: vapid,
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

export async function saveSubscription(sub: { endpoint: string; keys: { p256dh: string; auth: string } }): Promise<void> {
  await db
    .insert(pushSubscriptions)
    .values({ endpoint: sub.endpoint, keys: sub.keys })
    .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: { keys: sub.keys } });
}

export async function deleteSubscription(endpoint: string): Promise<void> {
  await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint));
}
