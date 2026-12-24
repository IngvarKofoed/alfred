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

// The tile (docs/specs/2026-12-24-choose-an-icon-and-colour-for-each-agent.md). A .ts file, so no JSX.
const { createElement } = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');
const { Monogram } = await import('./Monogram');
const tile = (agent: { id: string; name: string; icon?: string | null; hue?: number | null }) => renderToStaticMarkup(createElement(Monogram, { agent }));
const ID = '3f1c2a9e-1b2c-4d5e-8f90-123456789abc';

test('with no icon or hue: the upper-cased first letter on the hashed hue, as before', () => {
  const html = tile({ id: ID, name: 'ada', icon: null, hue: null });
  assert.equal(html, `<span class="mono" style="--h:${monogramHue(ID)}" aria-hidden="true">A</span>`);
  assert.equal(tile({ id: ID, name: 'ada' }), html);
});

test('with an icon and a hue: an svg and no letter, on the chosen hue', () => {
  const html = tile({ id: ID, name: 'ada', icon: 'mail', hue: 178 });
  assert.match(html, /<svg[^>]*>/);
  assert.match(html, /--h:178/);
  assert.doesNotMatch(html, />A</);
});

test('an unknown icon draws the letter; hue 0 is red, not automatic', () => {
  const html = tile({ id: ID, name: 'ada', icon: 'no-such-icon', hue: 0 });
  assert.doesNotMatch(html, /<svg/);
  assert.match(html, />A<\/span>$/);
  assert.match(html, /--h:0"/);
});
