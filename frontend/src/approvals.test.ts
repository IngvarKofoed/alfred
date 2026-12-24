import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ApprovalStatus } from './api';
import { outcomeOf, rawOpenAtStart, sortDecided, sortPending } from './approvals';

test('each decided status has its label and tone', () => {
  const want: Record<Exclude<ApprovalStatus, 'pending'>, [string, string]> = {
    approved: ['Approved', 'ok'],
    done: ['Done', 'ok'],
    rejected: ['Rejected', 'bad'],
    failed: ['Failed', 'bad'],
    refused: ['Refused', 'bad'],
    executing: ['Running…', 'live'],
    expired: ['Expired', 'neutral'],
    cancelled: ['Cancelled', 'neutral'],
  };
  for (const [status, [label, tone]] of Object.entries(want)) {
    const o = outcomeOf(status as Exclude<ApprovalStatus, 'pending'>);
    assert.equal(o.label, label, status);
    assert.equal(o.tone, tone, status);
    assert.equal(o.text, label, status);
  }
});

test('the outcome text keeps the reason', () => {
  assert.equal(outcomeOf('rejected', 'not now').text, 'Rejected: not now');
  assert.equal(outcomeOf('failed', 'timeout').text, 'Failed: timeout');
  assert.equal(outcomeOf('refused', 'changed').text, 'Refused: changed');
  assert.equal(outcomeOf('rejected', 'not now').label, 'Rejected');
});

test('the raw call starts open only for a pending call without details', () => {
  assert.equal(rawOpenAtStart('pending', null), true);
  assert.equal(rawOpenAtStart('pending', undefined), true);
  assert.equal(rawOpenAtStart('pending', {}), true);
  assert.equal(rawOpenAtStart('pending', { To: 'a@b' }), false);
  for (const s of ['approved', 'rejected', 'executing', 'done', 'failed', 'refused', 'expired', 'cancelled'] as const) {
    assert.equal(rawOpenAtStart(s, null), false, s);
  }
});

test('pending runs oldest first', () => {
  const list = [{ createdAt: '2026-12-24T10:00:00Z' }, { createdAt: '2026-12-24T08:00:00Z' }, { createdAt: '2026-12-24T09:00:00Z' }];
  assert.deepEqual(sortPending(list).map((a) => a.createdAt.slice(11, 13)), ['08', '09', '10']);
});

test('decided runs newest decision first, falling back to createdAt', () => {
  const list = [
    { id: 'a', createdAt: '2026-12-20T00:00:00Z', decidedAt: '2026-12-23T00:00:00Z' },
    { id: 'b', createdAt: '2026-12-22T00:00:00Z', decidedAt: null },
    { id: 'c', createdAt: '2026-12-21T00:00:00Z', decidedAt: '2026-12-24T00:00:00Z' },
  ];
  assert.deepEqual(sortDecided(list).map((a) => a.id), ['c', 'a', 'b']);
});
