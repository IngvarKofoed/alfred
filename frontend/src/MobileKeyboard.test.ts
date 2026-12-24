import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KEYS, SPECIAL } from './MobileKeyboard';

test('Page Up and Page Down have their X11 keysyms', () => {
  assert.equal(KEYS.Page_Up, 0xff55);
  assert.equal(KEYS.Page_Down, 0xff56);
});

test('the key row has PgUp and PgDn after Tab', () => {
  assert.deepEqual(
    SPECIAL.map((k) => k.label),
    ['Esc', 'Tab', 'PgUp', 'PgDn', '←', '↑', '↓', '→', '⌫', 'Enter'],
  );
  assert.equal(SPECIAL[2].keysym, KEYS.Page_Up);
  assert.equal(SPECIAL[3].keysym, KEYS.Page_Down);
});
