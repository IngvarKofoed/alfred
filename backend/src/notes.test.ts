/** The notes marker (docs/specs/2026-12-24-don-t-screen-alfred-s-own-notes.md). */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { alfredOnly, splitNotes, withNotes } from './notes.js';

describe('notes marker', () => {
  test('splitNotes separates a marked object', () => {
    const r = withNotes({ url: 'https://a', snapshot: 's' }, { note: 'cut' });
    assert.deepEqual(r, { url: 'https://a', snapshot: 's', note: 'cut' });
    assert.deepEqual(splitNotes(r), { outside: { url: 'https://a', snapshot: 's' }, notes: { note: 'cut' } });
  });

  test('alfredOnly has an empty outside part', () => {
    assert.deepEqual(splitNotes(alfredOnly({ error: 'The browser is turned off.' })), {
      outside: {},
      notes: { error: 'The browser is turned off.' },
    });
  });

  test('unmarked values pass through', () => {
    for (const v of [{ a: 1 }, 'text', null, undefined, [1, 2], 5]) assert.deepEqual(splitNotes(v), { outside: v, notes: null });
  });

  test('a spread copy is unmarked', () => {
    const copy = { ...withNotes({ a: 1 }, { note: 'x' }) };
    assert.deepEqual(splitNotes(copy), { outside: { a: 1, note: 'x' }, notes: null });
  });

  test('JSON is the plain merge', () => {
    const a = { url: 'u', title: 't' };
    const b = { note: 'n' };
    assert.equal(JSON.stringify(withNotes(a, b)), JSON.stringify({ ...a, ...b }));
  });

  test('a note wins a key collision', () => {
    const r = withNotes({ note: 'x' }, { note: 'y' });
    assert.equal(r.note, 'y');
    assert.deepEqual(splitNotes(r), { outside: {}, notes: { note: 'y' } });
  });

  test('an empty notes object leaves everything outside', () => {
    assert.deepEqual(splitNotes(withNotes({ a: 1 }, {})), { outside: { a: 1 }, notes: {} });
  });
});
