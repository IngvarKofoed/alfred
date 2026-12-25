import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ago, minutes } from './format';

// Local times, so "Yesterday" means the calendar day before in whatever zone the test runs.
const now = new Date(2026, 11, 24, 10, 0).getTime();
const at = (...a: [number, number, number, number, number]) => new Date(...a).toISOString();

test('under a minute is now', () => {
  assert.equal(ago(at(2026, 11, 24, 9, 59), now + 30_000 - 60_000), 'now');
});

test('minutes under an hour', () => {
  assert.equal(ago(at(2026, 11, 24, 9, 57), now), '3 min');
});

test('hours on the same day', () => {
  assert.equal(ago(at(2026, 11, 24, 9, 0), now), '1 h');
  assert.equal(ago(at(2026, 11, 24, 0, 30), now), '9 h');
});

test('the previous calendar day is Yesterday, even across midnight', () => {
  const justAfterMidnight = new Date(2026, 11, 24, 0, 30).getTime();
  assert.equal(ago(at(2026, 11, 23, 23, 0), justAfterMidnight), 'Yesterday');
  assert.equal(ago(at(2026, 11, 23, 8, 0), now), 'Yesterday');
});

test('older is a date, with the year only when it differs', () => {
  const d = ago(at(2026, 11, 20, 8, 0), now);
  assert.match(d, /20/);
  assert.doesNotMatch(d, /2026/);
  assert.match(ago(at(2025, 11, 20, 8, 0), now), /2025/);
});

test('voice minutes have one decimal', () => {
  assert.equal(minutes(192), '3.2 min');
  assert.equal(minutes(0), '0.0 min');
});
