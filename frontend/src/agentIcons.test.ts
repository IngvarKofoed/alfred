import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as lucide from 'lucide-react';
import { AGENT_ICONS, agentIcon, searchAgentIcons } from './agentIcons';

const names = AGENT_ICONS.map(([name]) => name);

test('names are unique, well formed, and look up to their component', () => {
  assert.equal(new Set(names).size, names.length);
  for (const [name, Component] of AGENT_ICONS) {
    assert.match(name, /^[a-z0-9-]{1,64}$/);
    assert.equal(agentIcon(name), Component);
  }
});

test('each name is the kebab form of the very same lucide-react export', () => {
  const exports = lucide as unknown as Record<string, unknown>;
  for (const [name, Component] of AGENT_ICONS) {
    const pascal = name
      .split('-')
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join('');
    assert.ok(pascal in exports, `${name}: no export ${pascal}`);
    assert.equal(exports[pascal], Component, name);
  }
});

test('the set is 120 to 200 icons and has the essentials', () => {
  assert.ok(AGENT_ICONS.length >= 120 && AGENT_ICONS.length <= 200, String(AGENT_ICONS.length));
  for (const n of ['mail', 'calendar', 'utensils', 'wallet', 'star', 'sparkles', 'compass', 'bell']) {
    assert.ok(names.includes(n), n);
  }
});

test('search matches name and keywords, trimmed and case-insensitive', () => {
  assert.ok(searchAgentIcons('mail').some(([n]) => n === 'mail'));
  assert.ok(searchAgentIcons('  FOOD ').some(([n]) => n === 'utensils'));
  assert.deepEqual(searchAgentIcons('zzz'), []);
  assert.deepEqual(searchAgentIcons(''), [...AGENT_ICONS]);
  assert.deepEqual(searchAgentIcons('   '), [...AGENT_ICONS]);
});

test('agentIcon returns undefined for missing names', () => {
  assert.equal(agentIcon(null), undefined);
  assert.equal(agentIcon(undefined), undefined);
  assert.equal(agentIcon('no-such-icon'), undefined);
});
