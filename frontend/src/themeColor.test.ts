import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { isHomeRoute, themeColorVar } from './themeColor';

test('home: empty, bare and unknown hashes, as parseRoute maps them', () => {
  for (const hash of ['', '#', '#/', '#/a', '#/agents', '#/a/', '#/whatever', '#/settings']) {
    assert.equal(isHomeRoute(hash), true, hash);
    assert.equal(themeColorVar(hash, true), '--panel', hash);
  }
});

test('not home: approvals, usage, new and agent views', () => {
  for (const hash of ['#/approvals', '#/usage', '#/new', '#/a/x', '#/a/x/tasks', '#/a/x/browser', '#/agents/x/settings', 'approvals']) {
    assert.equal(isHomeRoute(hash), false, hash);
    assert.equal(themeColorVar(hash, true), '--bg', hash);
  }
});

test('desktop is always --bg', () => {
  assert.equal(themeColorVar('#/', false), '--bg');
});

test('the inline script in index.html carries the same rule', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const split = html.match(/const \[p0, p1\] = location\.hash(.*);/)?.[1];
  const home = html.match(/const home = (.*);/)?.[1];
  assert.ok(split && home, 'rule found in index.html');
  const inline = new Function('hash', `const [p0, p1] = hash${split}; return ${home};`) as (hash: string) => boolean;
  const hashes = ['', '#', '#/', '#/a', '#/a/', '#/x', '#/approvals', '#/usage', '#/new', '#/a/x', '#/a/x/memory', '#/agents/x'];
  for (const hash of hashes) assert.equal(inline(hash), isHomeRoute(hash), hash);
});
