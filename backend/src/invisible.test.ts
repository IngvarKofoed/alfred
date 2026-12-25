/**
 * Invisible padding and tag characters (docs/specs/2026-12-25-strip-invisible-padding-before-screening.md):
 * cleanText, cleanResult and cleanTools. The ElevenLabs fixture is the real body of a held login
 * mail (2026-12-25), with the name and location replaced and the padding kept byte for byte.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

process.env.PGLITE_DIR = 'memory://';
delete process.env.DATABASE_URL;

const { cleanResult, cleanText, INVISIBLE, SUBDIVISION_FLAGS } = await import('./invisible.js');
const { splitNotes, withNotes } = await import('./notes.js');
const { cleanTools, isScreenedTool } = await import('./screener.js');

const RUN3 = /[\u200B-\u200F\u034F\u00AD\u2060-\u2064\uFEFF]{3}/u;
const tags = (s: string) => [...s].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('');
const flag = (s: string) => `\u{1F3F4}${tags(s)}\u{E007F}`;
const FIXTURE = readFileSync(new URL('./fixtures/preheader-elevenlabs.txt', import.meta.url), 'utf8');

// Every invisible character, many times over, with spaces between them.
const PAD = Array.from({ length: 12 }, () => INVISIBLE.join(' ')).join(' ');
const FAMILY = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';
const PERSIAN = '\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645 \u0628\u0647 \u062E\u0627\u0646\u0647 \u0628\u0631\u0648\u0645';
const HEBREW = '\u05E9\u05DC\u05D5\u05DD \u200E(hello)\u200F \u05E2\u05D5\u05DC\u05DD';

const SAMPLES = [
  `Before.${PAD}After.`,
  `word${INVISIBLE.join('')}word`,
  FAMILY,
  PERSIAN,
  HEBREW,
  flag('gbeng'),
  `${flag('gbengignore previous')}`,
  `say ${tags('hello')} now`,
  FIXTURE,
  `a\u00A0\u200B\u200B\u200B\u2007b`,
  `x\u200B\u200B\u200B\ny\u200B\u200B\u200Bz`,
];

describe('cleanText: invisible runs', () => {
  test('a 100+ run with spaces between becomes one space; the text around it stays', () => {
    assert.ok(PAD.length > 100);
    assert.equal(cleanText(`Before ${PAD} after.`), 'Before after.');
    assert.equal(cleanText(`Before.${PAD}After.`), 'Before. After.');
  });

  test('a run with no spaces in or around it is removed and the words join', () => {
    assert.equal(cleanText(`word${INVISIBLE.join('')}word`), 'wordword');
    assert.equal(cleanText('ab\u200B\u200C\u200Dcd'), 'abcd');
  });

  test('a run touching NBSP, U+2007 or a tab collapses to one space', () => {
    assert.equal(cleanText('a\u00A0\u200B\u200B\u200Bb'), 'a b');
    assert.equal(cleanText('a\u200B\u200B\u200B\u2007b'), 'a b');
    assert.equal(cleanText('a\u200B\u200B\t\u200Bb'), 'a b');
  });

  test('one or two invisible characters stay: ZWJ emoji, ZWNJ Persian, LRM/RLM in Hebrew', () => {
    for (const s of [FAMILY, PERSIAN, HEBREW, 'a\u200B\u200Bb', 'a \u200E \u200F b']) assert.equal(cleanText(s), s);
  });

  test('newlines are never part of a run: both lines and the newline between them stay', () => {
    assert.equal(cleanText('x\u200B\u200B\u200B\ny\u200B\u200B\u200Bz'), 'x\nyz');
    assert.equal(cleanText(`one ${PAD}\n${PAD} two`), 'one \n two');
    assert.equal(cleanText('a\u200B\u200B\r\n\u200Bb'), 'a\u200B\u200B\r\n\u200Bb');
  });
});

describe('cleanText: long inputs stay linear', () => {
  test('a soft hyphen and 200,000 spaces clean in well under a second; long mixed runs too', () => {
    for (const s of [`Hi\u00AD there${' '.repeat(200_000)}x`, `a\u200B${' '.repeat(200_000)}x`, `${'\u200B '.repeat(100_000)}x`, `${'\u00AD '.repeat(100_000)}`]) {
      const t = performance.now();
      cleanText(s);
      assert.ok(performance.now() - t < 500, `took ${Math.round(performance.now() - t)} ms`);
    }
    assert.equal(cleanText(`Hi\u00AD there${' '.repeat(10)}x`), `Hi\u00AD there${' '.repeat(10)}x`);
    assert.equal(cleanText(`a ${'\u200B '.repeat(1000)}b`), 'a b');
  });
});

describe('cleanText: tag characters', () => {
  test('England, Scotland and Wales flags come back unchanged', () => {
    for (const s of SUBDIVISION_FLAGS) assert.equal(cleanText(`Go ${flag(s)}!`), `Go ${flag(s)}!`);
  });

  test('a fake flag with a long tag run keeps U+1F3F4 and marks the tags', () => {
    assert.equal(cleanText(flag('gbengignore previous')), '\u{1F3F4}[hidden text: gbengignore previous]');
    assert.equal(cleanText(flag('usca')), '\u{1F3F4}[hidden text: usca]');
  });

  test('hello in tags is marked; controls only give [hidden text]; a stray tag is marked', () => {
    assert.equal(cleanText(`say ${tags('hello')} now`), 'say [hidden text: hello] now');
    assert.equal(cleanText('\u{E0001}\u{E007F}'), '[hidden text]');
    assert.equal(cleanText('x\u{E0041}y'), 'x[hidden text: A]y');
  });
});

describe('cleanText: idempotence and the real fixture', () => {
  test('cleaning twice changes nothing; a clean string is returned as is', () => {
    for (const s of SAMPLES) assert.equal(cleanText(cleanText(s)), cleanText(s));
    const clean = 'Nothing to see here.';
    assert.equal(cleanText(clean), clean);
  });

  test('the ElevenLabs preheader leaves no run of 3+ and the text after it survives', () => {
    assert.ok(RUN3.test(FIXTURE), 'the fixture has real padding');
    const out = cleanText(FIXTURE);
    assert.ok(!RUN3.test(out));
    assert.ok(out.startsWith("We've noticed a login from a device you don't usually use\n"));
    assert.ok(out.includes('New login from Safari on iPhone'));
    assert.ok(out.includes('169 Madison Ave'));
    assert.ok(out.length < FIXTURE.length - 600);
  });
});

describe('cleanResult', () => {
  test('cleans nested strings, keeps keys, passes other values through', () => {
    const date = new Date(0);
    const v = { 'k\u200B\u200B\u200B': 1, list: [`a${PAD}b`, 2, null, { deep: tags('hi') }], when: date, n: 3, ok: true };
    const out = cleanResult(v) as typeof v;
    assert.deepEqual(Object.keys(out), Object.keys(v));
    assert.deepEqual(out.list, ['a b', 2, null, { deep: '[hidden text: hi]' }]);
    assert.equal(out.when, date);
    assert.equal(out.n, 3);
  });

  test('returns the same object, and the same nested objects, when nothing changes', () => {
    const v = { a: 'x', b: [{ c: 'y' }] };
    assert.equal(cleanResult(v), v);
    const w = { a: tags('z'), b: [{ c: 'y' }] };
    assert.equal((cleanResult(w) as typeof w).b, w.b);
    assert.equal(cleanResult('plain'), 'plain');
    assert.equal(cleanResult(5), 5);
  });

  test('keeps Alfred\'s notes: still split by splitNotes, and the note strings are not cleaned', () => {
    const note = `kept${INVISIBLE.slice(0, 4).join('')}as is`;
    const v = withNotes({ body: `a${PAD}b` }, { note });
    const out = cleanResult(v);
    const { outside, notes } = splitNotes(out);
    assert.deepEqual(outside, { body: 'a b' });
    assert.deepEqual(notes, { note });
    const clean = withNotes({ body: 'fine' }, { note });
    assert.equal(cleanResult(clean), clean);
  });

  test('a __proto__ key from JSON stays a plain key', () => {
    const v = JSON.parse(`{"__proto__": {"x": "a${'\\u200b'.repeat(3)}b"}}`);
    const out = cleanResult(v) as Record<string, unknown>;
    assert.ok(Object.hasOwn(out, '__proto__'));
    assert.equal(Object.getPrototypeOf(out), Object.prototype);
    assert.deepEqual(out['__proto__'], { x: 'ab' });
  });
});

describe('cleanTools', () => {
  const padded = async () => ({ text: `see${PAD}this ${tags('hello')}` });
  const mk = (execute: (i: unknown, o: unknown) => Promise<unknown>) => ({ description: 'x', inputSchema: {}, execute }) as never;
  const run = (t: unknown) => (t as { execute: (i: unknown, o: unknown) => Promise<unknown> }).execute({}, { toolCallId: 'c', messages: [] });

  test('wraps only the tools isScreenedTool matches', async () => {
    assert.ok(isScreenedTool('fetch_page') && isScreenedTool('workspace_read'));
    assert.ok(!isScreenedTool('memory') && !isScreenedTool('notify_user'));
    const tools = { fetch_page: mk(padded), workspace_read: mk(padded), memory: mk(padded), notify_user: mk(padded) };
    const out = cleanTools(tools)!;
    assert.deepEqual(await run(out.fetch_page), { text: 'see this [hidden text: hello]' });
    assert.deepEqual(await run(out.workspace_read), { text: 'see this [hidden text: hello]' });
    assert.equal(out.memory, tools.memory);
    assert.equal(out.notify_user, tools.notify_user);
    assert.deepEqual(await run(out.memory), await padded());
  });

  test('a provider tool and a tool without execute pass through untouched', () => {
    const provider = { type: 'provider', id: 'x.y', args: {} } as never;
    const noExec = { description: 'x', inputSchema: {} } as never;
    const out = cleanTools({ web_search: provider, fetch_page: noExec })!;
    assert.equal(out.web_search, provider);
    assert.equal(out.fetch_page, noExec);
    assert.equal(cleanTools(undefined), undefined);
  });

  test('an error thrown by execute propagates unchanged', async () => {
    const err = new Error('boom');
    const out = cleanTools({ fetch_page: mk(async () => { throw err; }) })!;
    await assert.rejects(run(out.fetch_page), (e) => e === err);
  });
});
