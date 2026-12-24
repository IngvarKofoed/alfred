import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserState } from './api';
import { getSnapshot, leaseEndedNotice, postBrowserState, refreshBrowserState, subscribe } from './browserState';

const state = (enabled: boolean) => ({ enabled }) as BrowserState;

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

test('two subscribers of one agent see one state', async () => {
  let a = 0;
  let b = 0;
  const offA = subscribe('one', () => a++);
  const offB = subscribe('one', () => b++);
  await refreshBrowserState('one', async () => state(true));
  assert.equal(a, 1);
  assert.equal(b, 1);
  assert.equal(getSnapshot('one').state?.enabled, true);
  offA();
  offB();
});

test('a slower refresh in flight does not overwrite a posted state', async () => {
  const slow = deferred<BrowserState>();
  const refreshing = refreshBrowserState('two', () => slow.promise);
  await postBrowserState('two', Promise.resolve(state(false)));
  slow.resolve(state(true));
  await refreshing;
  assert.equal(getSnapshot('two').state?.enabled, false);
});

test('an older refresh reply is dropped after a newer one', async () => {
  const first = deferred<BrowserState>();
  const one = refreshBrowserState('three', () => first.promise);
  await refreshBrowserState('three', async () => state(true));
  first.resolve(state(false));
  await one;
  assert.equal(getSnapshot('three').state?.enabled, true);
});

test('agents do not share state', async () => {
  let calls = 0;
  const off = subscribe('four', () => calls++);
  await postBrowserState('five', Promise.resolve(state(true)));
  assert.equal(calls, 0);
  assert.equal(getSnapshot('four').state, undefined);
  assert.equal(getSnapshot('five').state?.enabled, true);
  off();
});

test('a failed load keeps the last state and reports the error', async () => {
  await refreshBrowserState('six', async () => state(true));
  await refreshBrowserState('six', async () => {
    throw new Error('offline');
  });
  assert.equal(getSnapshot('six').state?.enabled, true);
  assert.equal(getSnapshot('six').loadError, 'offline');
});

test('the notice says why control went back by itself', () => {
  const at = '2026-12-24T14:02:00.000Z';
  const time = (iso: string) => (iso === at ? '14:02' : '?');
  assert.equal(
    leaseEndedNotice({ reason: 'left', at }, time),
    'Control went back to the agent at 14:02: the Browser view was away for 30 seconds',
  );
  assert.equal(leaseEndedNotice({ reason: 'idle', at }, time), 'Control went back to the agent at 14:02: 10 minutes without input');
  assert.equal(leaseEndedNotice(null, time), undefined);
});
