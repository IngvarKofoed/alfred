import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FRESH_AFTER, isFresh, isPhoneApp, resetOnLoad, resetTarget } from './freshStart';

const now = 10_000_000;

test('isFresh: no stamp is fresh, 4:59 is not, 5:00 and beyond are', () => {
  assert.equal(isFresh(now, undefined), true);
  assert.equal(isFresh(now, now - (FRESH_AFTER - 1000)), false);
  assert.equal(isFresh(now, now - FRESH_AFTER), true);
  assert.equal(isFresh(now, now - FRESH_AFTER - 1), true);
});

test('resetOnLoad: a push window never resets', () => {
  for (const navType of ['navigate', 'reload', undefined]) {
    for (const lastActive of [undefined, now, now - 10 * FRESH_AFTER]) {
      assert.equal(resetOnLoad({ push: true, navType, lastActive, now }), false);
    }
  }
});

test('resetOnLoad: a quick reload keeps, an old or unstamped reload resets', () => {
  assert.equal(resetOnLoad({ push: false, navType: 'reload', lastActive: now - 60_000, now }), false);
  assert.equal(resetOnLoad({ push: false, navType: 'reload', lastActive: now - FRESH_AFTER, now }), true);
  assert.equal(resetOnLoad({ push: false, navType: 'reload', lastActive: undefined, now }), true);
});

test('resetOnLoad: a navigation resets even with a recent stamp', () => {
  assert.equal(resetOnLoad({ push: false, navType: 'navigate', lastActive: now - 60_000, now }), true);
});

test('resetTarget: leaves any other view for the first agent', () => {
  const agents = [{ id: 'a1' }, { id: 'a2' }];
  for (const hash of ['#/usage', '#/a/a1/browser', '#/a/a1/settings', '#/a/a2/tasks', '#/a/a2', '', '#/', '#/approvals']) {
    assert.equal(resetTarget(agents, hash), '#/a/a1', hash);
  }
});

test('resetTarget: nothing without agents, nothing on the first agent chat', () => {
  assert.equal(resetTarget([], '#/usage'), undefined);
  assert.equal(resetTarget(undefined, '#/usage'), undefined);
  assert.equal(resetTarget([{ id: 'a1' }], '#/a/a1'), undefined);
});

test('isPhoneApp: standalone with a coarse pointer, or iOS standalone', () => {
  const mm = (standalone: boolean, coarse: boolean) => (q: string) => ({
    matches: q === '(display-mode: standalone) and (pointer: coarse)' && standalone && coarse,
  });
  assert.equal(isPhoneApp(mm(true, true), undefined), true);
  assert.equal(isPhoneApp(mm(false, false), true), true);
  assert.equal(isPhoneApp(mm(false, true), undefined), false);
  assert.equal(isPhoneApp(mm(true, false), undefined), false);
  assert.equal(isPhoneApp(mm(false, false), false), false);
});
