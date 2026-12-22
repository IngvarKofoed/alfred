/**
 * Web Push keys: Alfred makes its own VAPID pair once and keeps it, against an in-memory PGlite.
 * Env is set before the dynamic imports, so the real data/pglite is never opened.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.PGLITE_DIR = 'memory://';
delete process.env.DATABASE_URL;
delete process.env.VAPID_PUBLIC_KEY;
delete process.env.VAPID_PRIVATE_KEY;

const { db } = await import('./db/client.js');
const { settings } = await import('./db/schema.js');
const { pushPublicKey, saveSubscription } = await import('./notify.js');
const { eq } = await import('drizzle-orm');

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
