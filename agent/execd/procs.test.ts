// The kill selection, over fake /proc listings. Never kills anything.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProcInfo } from './procs.js';
import { parseStat, parseUid, selectVictims } from './procs.js';

const UID = 1000;
const MARK = 'EXECD_SCOPE=abc';
const p = (pid: number, ppid: number, extra: Partial<ProcInfo> = {}): ProcInfo => ({ pid, ppid, uid: UID, state: 'S', ...extra });

test('parseStat handles names with spaces and parentheses', () => {
  assert.deepEqual(parseStat('42 (we ird) (name)) R 7 42 42 0 -1'), { state: 'R', ppid: 7 });
  assert.deepEqual(parseStat('1 (tini) S 0 1 1 0'), { state: 'S', ppid: 0 });
  assert.equal(parseStat('garbage'), null);
});

test('parseUid reads the real uid', () => {
  assert.equal(parseUid('Name:\tbash\nUid:\t1000\t1000\t1000\t1000\nGid:\t1000'), 1000);
  assert.equal(parseUid('Name:\tbash'), null);
});

// Container: 1 tini -> 7 execd -> 20 bash -> 21 python; 30 is a setsid orphan under tini;
// 31 a zombie; 40 belongs to root.
const container = [
  p(1, 0),
  p(7, 1),
  p(20, 7),
  p(21, 20),
  p(30, 1),
  p(31, 1, { state: 'Z' }),
  p(40, 1, { uid: 0 }),
];

test('scope all kills everything except execd, its ancestors, PID 1, zombies and other users', () => {
  const v = selectVictims(container, { scope: 'all', selfPid: 7, selfUid: UID, marker: MARK });
  assert.deepEqual(v.sort((a, b) => a - b), [20, 21, 30]);
});

test('scope all keeps every ancestor when execd is not PID 2', () => {
  // 1 docker-init -> 2 tini -> 3 execd
  const procs = [p(1, 0), p(2, 1), p(3, 2), p(4, 3), p(5, 1)];
  const v = selectVictims(procs, { scope: 'all', selfPid: 3, selfUid: UID, marker: MARK });
  assert.deepEqual(v.sort((a, b) => a - b), [4, 5]);
});

test('scope all with execd as PID 1', () => {
  const procs = [p(1, 0), p(9, 1), p(10, 9)];
  const v = selectVictims(procs, { scope: 'all', selfPid: 1, selfUid: UID, marker: MARK });
  assert.deepEqual(v.sort((a, b) => a - b), [9, 10]);
});

test('scope descendants takes only descendants and marked processes', () => {
  // Host: 1 systemd -> 500 shell -> 600 test runner -> 700 execd -> 701 bash -> 702 sleep.
  // 800 is a setsid orphan of a command (marked), 900 an unrelated user process,
  // 901 an unrelated process whose environment can't be read.
  const procs = [
    p(1, 0),
    p(500, 1),
    p(600, 500),
    p(700, 600),
    p(701, 700),
    p(702, 701),
    p(800, 1, { environ: ['PATH=/bin', MARK] }),
    p(900, 500, { environ: ['PATH=/bin', 'EXECD_SCOPE=other'] }),
    p(901, 1),
  ];
  const v = selectVictims(procs, { scope: 'descendants', selfPid: 700, selfUid: UID, marker: MARK });
  assert.deepEqual(v.sort((a, b) => a - b), [701, 702, 800]);
});

test('scope descendants never takes execd or its ancestors even if marked', () => {
  const procs = [p(1, 0), p(600, 1, { environ: [MARK] }), p(700, 600, { environ: [MARK] })];
  const v = selectVictims(procs, { scope: 'descendants', selfPid: 700, selfUid: UID, marker: MARK });
  assert.deepEqual(v, []);
});

test('a ppid cycle in a broken listing does not loop forever', () => {
  const procs = [p(1, 0), p(5, 6), p(6, 5), p(7, 1)];
  const v = selectVictims(procs, { scope: 'descendants', selfPid: 7, selfUid: UID, marker: MARK });
  assert.deepEqual(v, []);
});
