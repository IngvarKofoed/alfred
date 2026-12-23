/**
 * Web Push keys: Alfred makes its own VAPID pair once and keeps it, against an in-memory PGlite.
 * Env is set before the dynamic imports, so the real data/pglite is never opened.
 */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

process.env.PGLITE_DIR = 'memory://';
delete process.env.DATABASE_URL;
delete process.env.VAPID_PUBLIC_KEY;
delete process.env.VAPID_PRIVATE_KEY;

const { db } = await import('./db/client.js');
const { agents, approvals, messages, settings } = await import('./db/schema.js');
const { badgeCount, badgeOverride, notify, pushOverride, pushPublicKey, saveSubscription, sendPush } = await import('./notify.js');
const { createLeases, setLeases } = await import('./browser/lease.js');
const { eq, sql } = await import('drizzle-orm');

test('makes a VAPID key pair on first use, stores it, and keeps returning it', async () => {
  const first = await pushPublicKey();
  assert.match(first, /^[A-Za-z0-9_-]{80,}$/);
  const [row] = await db.select().from(settings).where(eq(settings.key, 'vapid'));
  const stored = row?.value as { publicKey: string; privateKey: string };
  assert.equal(stored.publicKey, first);
  assert.ok(stored.privateKey.length > 20);
  assert.equal(await pushPublicKey(), first);
});

test('a subscribing https page becomes the VAPID subject; other origins are ignored', async () => {
  const sub = { endpoint: 'https://push.example/1', keys: { p256dh: 'p', auth: 'a' } };
  await saveSubscription(sub, 'http://insecure.example');
  let [row] = await db.select().from(settings).where(eq(settings.key, 'vapidSubject'));
  assert.equal(row, undefined);
  await saveSubscription(sub, 'https://host.tailnet.ts.net:5173');
  [row] = await db.select().from(settings).where(eq(settings.key, 'vapidSubject'));
  assert.equal(row?.value, 'https://host.tailnet.ts.net:5173');
});

// ---------------------------------------------------------------------------
// The app icon badge (docs/specs/2026-12-23-app-icon-badge-on-ios.md)

type PushPayload = import('./notify.js').PushPayload;

afterEach(async () => {
  await db.delete(approvals);
  await db.delete(agents);
  setLeases(createLeases());
  pushOverride.fn = undefined;
  badgeOverride.fn = undefined;
});

async function makeAgent(seenAt: Date | null = null) {
  const [a] = await db.insert(agents).values({ name: 'Ada', provider: 'anthropic', model: 'm', seenAt }).returning();
  return a!;
}

async function say(agentId: string, role: 'user' | 'assistant', createdAt?: Date) {
  await db.insert(messages).values({ id: crypto.randomUUID(), agentId, role, content: 'hi', ...(createdAt ? { createdAt } : {}) });
}

async function approve(agentId: string, status: 'pending' | 'approved' | 'rejected' | 'expired') {
  await db.insert(approvals).values({
    id: crypto.randomUUID(),
    toolCallId: crypto.randomUUID(),
    agentId,
    kind: 'chat',
    toolName: 'send_email',
    summary: 'Send',
    status,
  });
}

const ago = (ms: number) => new Date(Date.now() - ms);

test('badge count is 0 with nothing to show', async () => {
  assert.equal(await badgeCount(), 0);
});

test('an unseen agent counts for an assistant message, not for user messages alone', async () => {
  const a = await makeAgent(null);
  await say(a.id, 'user');
  assert.equal(await badgeCount(), 0);
  await say(a.id, 'assistant');
  assert.equal(await badgeCount(), 1);
});

test('only assistant messages newer than seen_at count', async () => {
  const a = await makeAgent(new Date());
  await say(a.id, 'assistant', ago(60_000));
  assert.equal(await badgeCount(), 0);
  await say(a.id, 'user', ago(-60_000));
  assert.equal(await badgeCount(), 0);
  await say(a.id, 'assistant', ago(-60_000));
  assert.equal(await badgeCount(), 1);
});

test('each unread agent counts once; marking one seen lowers the count', async () => {
  const a = await makeAgent();
  const b = await makeAgent();
  await say(a.id, 'assistant');
  await say(b.id, 'assistant');
  await say(b.id, 'assistant');
  assert.equal(await badgeCount(), 2);
  await db.update(agents).set({ seenAt: sql`now()` }).where(eq(agents.id, a.id));
  assert.equal(await badgeCount(), 1);
});

test('pending approvals add one each; decided and expired ones do not', async () => {
  const a = await makeAgent(new Date());
  await approve(a.id, 'pending');
  assert.equal(await badgeCount(), 1);
  await approve(a.id, 'approved');
  await approve(a.id, 'rejected');
  await approve(a.id, 'expired');
  assert.equal(await badgeCount(), 1);
  await say(a.id, 'assistant', ago(-60_000));
  assert.equal(await badgeCount(), 2);
});

test('an open takeover request adds one until it is cleared', async () => {
  const a = await makeAgent(new Date());
  const l = createLeases();
  setLeases(l);
  l.requestTakeover(a.id, 'chat');
  assert.equal(await badgeCount(), 1);
  l.reset(a.id);
  assert.equal(await badgeCount(), 0);
});

test('notify() stores the message and the push carries a count that includes it', async () => {
  const a = await makeAgent(new Date());
  const sent: PushPayload[] = [];
  pushOverride.fn = async (p) => void sent.push(p);
  await notify(a, { message: 'Done' });
  for (let i = 0; i < 200 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.badgeCount, 1);
  assert.equal(sent[0]!.body, 'Done');
});

test('a failing count still delivers the push, without badgeCount', async () => {
  const sent: PushPayload[] = [];
  pushOverride.fn = async (p) => void sent.push(p);
  badgeOverride.fn = async () => {
    throw new Error('db down');
  };
  await sendPush({ title: 't', body: 'b', url: '/' });
  assert.equal(sent.length, 1);
  assert.equal('badgeCount' in sent[0]!, false);
});
