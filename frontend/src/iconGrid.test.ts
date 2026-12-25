import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// Guards the CSS text of the icon grid, not the layout: no browser runs here.
const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`^${escaped} \\{([^}]*)\\}`, 'm'));
  assert.ok(match, `rule ${selector} not found`);
  return match[1];
}

test('.icon-grid uses fixed 44px columns and rows in a 232px scroll box', () => {
  const body = rule('.icon-grid');
  for (const decl of [
    'grid-template-columns: repeat(auto-fill, 44px)',
    'grid-auto-rows: 44px',
    'justify-content: space-between',
    'align-content: start',
    'max-height: 232px',
  ]) {
    assert.ok(body.includes(decl), `missing ${decl}`);
  }
});

test('.icon-grid button has a fixed size and no aspect-ratio', () => {
  const body = rule('.icon-grid button');
  for (const decl of ['width: 44px', 'height: 44px', 'min-height: 0']) {
    assert.ok(body.includes(decl), `missing ${decl}`);
  }
  assert.ok(!body.includes('aspect-ratio'), 'aspect-ratio must not return');
});

test('.icon-grid .none spans the row and centres itself', () => {
  const body = rule('.icon-grid .none');
  for (const decl of ['grid-column: 1 / -1', 'align-self: center', 'padding: 0 0.4rem']) {
    assert.ok(body.includes(decl), `missing ${decl}`);
  }
});
