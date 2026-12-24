import assert from 'node:assert/strict';
import { test } from 'node:test';
import { monogramHue } from './monogramHue';

test('is the same for the same id, and in 0–359', () => {
  for (const id of ['', 'a', '3f1c2a9e-1b2c-4d5e-8f90-123456789abc', 'x'.repeat(500)]) {
    const h = monogramHue(id);
    assert.equal(monogramHue(id), h);
    assert.ok(Number.isInteger(h) && h >= 0 && h <= 359, `${id}: ${h}`);
  }
});

test('depends only on the id, so a rename keeps the colour', () => {
  // The function takes no name at all; the Monogram passes agent.id.
  assert.equal(monogramHue.length, 1);
});

test('spreads across ids', () => {
  const ids = Array.from({ length: 40 }, (_, i) => `agent-${i}-${(i * 7919).toString(16)}`);
  const hues = new Set(ids.map(monogramHue));
  assert.ok(hues.size >= 30, `only ${hues.size} distinct hues`);
  const buckets = new Set([...hues].map((h) => Math.floor(h / 60)));
  assert.ok(buckets.size >= 5, `only ${buckets.size} of 6 sixty-degree buckets used`);
});
