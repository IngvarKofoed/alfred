// Cleans untrusted text of invisible padding before the screener or the agent reads it
// (docs/specs/2026-12-25-strip-invisible-padding-before-screening.md). Pure: no I/O, and nothing
// imported but notes.ts. Runs of 3+ invisible characters (with any spaces between and around them)
// become one space or nothing; Unicode tag characters become visible `[hidden text: …]`, except in
// the three real subdivision flags. Single invisible characters and pairs stay: ZWJ in emoji, ZWNJ
// in Persian, direction marks in mixed RTL text. Cleaning twice changes nothing.

import { splitNotes, withNotes } from './notes.js';

/** The invisible set: zero-width and direction marks, CGJ, soft hyphen, word joiner and invisible operators, BOM. */
export const INVISIBLE = ['\u200B', '\u200C', '\u200D', '\u200E', '\u200F', '\u034F', '\u00AD', '\u2060', '\u2061', '\u2062', '\u2063', '\u2064', '\uFEFF'] as const;

/** The subdivision flags kept as they are: England, Scotland, Wales (U+1F3F4, tag spelling, U+E007F). */
export const SUBDIVISION_FLAGS = ['gbeng', 'gbsct', 'gbwls'] as const;

const I = '\\u200B-\\u200F\\u034F\\u00AD\\u2060-\\u2064\\uFEFF';
// Any Unicode space but a newline (\p{Zs} has none of \n, \r), plus tab.
const S = '\\p{Zs}\\t';
const tagSpelling = (s: string) => [...s].map((c) => `\\u{${(c.codePointAt(0)! + 0xe0000).toString(16)}}`).join('');

const ANY = new RegExp(`[${I}\\u{E0000}-\\u{E007F}]`, 'u');
const TAGS = new RegExp(`(\\u{1F3F4}(?:${SUBDIVISION_FLAGS.map(tagSpelling).join('|')})\\u{E007F})|[\\u{E0000}-\\u{E007F}]+`, 'gu');
// The leading spaces start only where a space run starts: without the lookbehind, every position
// inside a long space run would read to its end and back off, which is quadratic.
const RUN = new RegExp(`(?<![${S}])[${S}]*[${I}](?:[${I}${S}]*[${I}])?[${S}]*`, 'gu');
const ONE_I = new RegExp(`[${I}]`, 'gu');
const ONE_S = new RegExp(`[${S}]`, 'u');

function decodeTags(run: string): string {
  let out = '';
  for (const c of run) {
    const n = c.codePointAt(0)! - 0xe0000;
    if (n >= 0x20 && n <= 0x7e) out += String.fromCharCode(n);
  }
  return out ? `[hidden text: ${out}]` : '[hidden text]';
}

/** One string, cleaned. A string with nothing to clean comes back as is. */
export function cleanText(s: string): string {
  if (!ANY.test(s)) return s;
  const tagged = s.replace(TAGS, (m, flag?: string) => (flag ? m : decodeTags(m)));
  return tagged.replace(RUN, (m) => {
    if ((m.match(ONE_I)?.length ?? 0) < 3) return m;
    return ONE_S.test(m) ? ' ' : '';
  });
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

function walk(v: unknown): unknown {
  if (typeof v === 'string') return cleanText(v);
  if (Array.isArray(v)) {
    let changed = false;
    const out = v.map((x) => {
      const c = walk(x);
      if (c !== x) changed = true;
      return c;
    });
    return changed ? out : v;
  }
  if (isPlainObject(v)) {
    let changed = false;
    const out: Record<string, unknown> = Object.create(Object.getPrototypeOf(v));
    for (const [k, x] of Object.entries(v)) {
      const c = walk(x);
      if (c !== x) changed = true;
      // defineProperty, not assignment: a `__proto__` key from JSON.parse must stay a plain key.
      Object.defineProperty(out, k, { value: c, enumerable: true, writable: true, configurable: true });
    }
    return changed ? out : v;
  }
  return v;
}

/**
 * A whole tool result, cleaned: strings in arrays and plain objects, keys kept. Alfred's own notes
 * (notes.ts) aren't touched and keep their mark. A result with nothing to clean comes back as is.
 */
export function cleanResult(v: unknown): unknown {
  const { outside, notes } = splitNotes(v);
  const cleaned = walk(outside);
  if (cleaned === outside) return v;
  return notes ? withNotes(cleaned as object, notes) : cleaned;
}
