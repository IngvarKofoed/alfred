// execd over HTTP, run as a separate process on the host against a scratch directory.
// The kill scope is `descendants`, so only processes execd started are ever killed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const scratchBase = process.env.EXECD_TEST_SCRATCH ?? path.join(os.tmpdir(), 'claude-1000/s/184812885954/scratchpad');
const TOKEN = randomBytes(16).toString('hex');

let base: string; // holds root/ and outside/
let root: string;
let outside: string;
let child: ChildProcess;
let url: string;
/** Pids our test commands report; killed in after() if anything slipped through. */
const reported = new Set<number>();

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    // A zombie still answers signal 0; it's dead for our purposes.
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
}

async function call(route: string, body?: unknown, opts: { token?: string | null; signal?: AbortSignal } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const token = opts.token === undefined ? TOKEN : opts.token;
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const res = await fetch(url + route, {
    method: route === '/health' ? 'GET' : 'POST',
    headers,
    body: route === '/health' ? undefined : JSON.stringify(body ?? {}),
    signal: opts.signal,
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function readPid(file: string): Promise<number> {
  for (let i = 0; i < 100; i++) {
    try {
      const pid = Number((await fs.readFile(path.join(root, file), 'utf8')).trim());
      if (pid > 0) {
        reported.add(pid);
        return pid;
      }
    } catch {
      // not yet
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`no pid in ${file}`);
}

async function waitDead(pid: number, ms = 2000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return !alive(pid);
}

before(async () => {
  await fs.mkdir(scratchBase, { recursive: true });
  base = await fs.mkdtemp(path.join(scratchBase, 'execd-test-'));
  root = path.join(base, 'root');
  outside = path.join(base, 'outside');
  await fs.mkdir(path.join(root, '.home'), { recursive: true });
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'secret.txt'), 'outside secret');
  await fs.symlink(outside, path.join(root, 'out-link'));
  await fs.symlink(path.join(outside, 'secret.txt'), path.join(root, 'secret-link'));

  child = spawn(process.execPath, ['--import', 'tsx', path.join(here, 'main.ts')], {
    cwd: here,
    env: {
      PATH: process.env.PATH,
      HOME: path.join(root, '.home'),
      EXECD_TOKEN: TOKEN,
      EXECD_ROOT: root,
      EXECD_PORT: '0',
      EXECD_HOST: '127.0.0.1',
      EXECD_KILL_SCOPE: 'descendants',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  url = await new Promise<string>((resolve, reject) => {
    let out = '';
    child.stdout!.on('data', (c: Buffer) => {
      out += c.toString();
      const m = /listening on ([\d.]+):(\d+)/.exec(out);
      if (m) resolve(`http://${m[1]}:${m[2]}`);
    });
    child.once('exit', (code) => reject(new Error(`execd exited early (${code})`)));
    setTimeout(() => reject(new Error('execd did not start')), 15_000).unref();
  });
});

after(async () => {
  // Only processes this test started, by pid.
  for (const pid of reported) {
    if (alive(pid)) process.kill(pid, 'SIGKILL');
  }
  if (child?.pid && child.exitCode === null) {
    child.kill('SIGKILL');
  }
  if (base) await fs.rm(base, { recursive: true, force: true });
});

describe('auth', () => {
  test('health needs no token', async () => {
    assert.deepEqual(await call('/health', undefined, { token: null }), { status: 200, body: { ok: true } });
  });
  test('missing or wrong token is 401', async () => {
    assert.equal((await call('/files/list', {}, { token: null })).status, 401);
    assert.equal((await call('/files/list', {}, { token: 'nope' })).status, 401);
    assert.equal((await call('/exec', { command: 'true' }, { token: TOKEN + 'x' })).status, 401);
  });
  test('bad input is 400 with { error }', async () => {
    const r = await call('/exec', { command: 42 });
    assert.equal(r.status, 400);
    assert.equal(typeof r.body.error, 'string');
  });
});

describe('paths', () => {
  test('.. and absolute paths outside the root are refused', async () => {
    for (const p of ['../outside/secret.txt', '/etc/passwd', 'a/../../x']) {
      const r = await call('/files/read', { path: p });
      assert.equal(r.status, 400, p);
    }
    assert.equal((await call('/files/write', { path: '../evil.txt', content: 'x' })).status, 400);
    assert.equal(existsSync(path.join(base, 'evil.txt')), false);
    assert.equal((await call('/exec', { command: 'pwd', cwd: '..' })).status, 400);
  });
  test('an absolute path inside the root works', async () => {
    await call('/files/write', { path: 'abs.txt', content: 'abs' });
    const r = await call('/files/read', { path: path.join(root, 'abs.txt') });
    assert.equal(r.body.content, 'abs');
  });
  test('symlinks pointing outside are refused', async () => {
    assert.equal((await call('/files/read', { path: 'secret-link' })).status, 400);
    assert.equal((await call('/files/read', { path: 'out-link/secret.txt' })).status, 400);
    assert.equal((await call('/files/list', { path: 'out-link' })).status, 400);
    assert.equal((await call('/files/write', { path: 'out-link/new.txt', content: 'x' })).status, 400);
    assert.equal((await call('/files/write', { path: 'secret-link', content: 'x' })).status, 400);
    assert.equal((await call('/files/write', { path: 'out-link/deep/new.txt', content: 'x' })).status, 400);
    assert.equal(existsSync(path.join(outside, 'new.txt')), false);
    assert.equal(existsSync(path.join(outside, 'deep')), false);
    assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'outside secret');
    assert.equal((await call('/exec', { command: 'pwd', cwd: 'out-link' })).status, 400);
    assert.equal((await call('/files/delete', { paths: ['out-link/secret.txt'] })).status, 400);
  });
  test('a symlink inside the root is followed', async () => {
    await call('/files/write', { path: 'real/file.txt', content: 'hi' });
    await fs.symlink(path.join(root, 'real'), path.join(root, 'in-link'));
    assert.equal((await call('/files/read', { path: 'in-link/file.txt' })).body.content, 'hi');
  });
  test('listing shows symlinks as symlinks', async () => {
    const r = await call('/files/list', {});
    assert.equal(r.status, 200);
    const byName = Object.fromEntries(r.body.entries.map((e: any) => [e.name, e]));
    assert.equal(byName['out-link'].type, 'symlink');
    assert.equal(byName['real'].type, 'dir');
    assert.equal(byName['abs.txt'].type, 'file');
    assert.equal(byName['abs.txt'].size, 3);
    assert.ok(!Number.isNaN(Date.parse(byName['abs.txt'].modifiedAt)));
  });
});

describe('files', () => {
  test('write creates parents and reports bytes', async () => {
    const r = await call('/files/write', { path: 'a/b/c.txt', content: 'héllo' });
    assert.deepEqual(r.body, { ok: true, bytes: 6 });
    assert.equal(await fs.readFile(path.join(root, 'a/b/c.txt'), 'utf8'), 'héllo');
  });
  test('read with offset and limit', async () => {
    await call('/files/write', { path: 'long.txt', content: 'abcdefghij' });
    assert.deepEqual((await call('/files/read', { path: 'long.txt', offset: 2, limit: 3 })).body, {
      content: 'cde',
      totalChars: 10,
      truncated: true,
      binary: false,
    });
    assert.deepEqual((await call('/files/read', { path: 'long.txt', offset: 7 })).body, {
      content: 'hij',
      totalChars: 10,
      truncated: false,
      binary: false,
    });
  });
  test('read caps at 200,000 characters', async () => {
    await fs.writeFile(path.join(root, 'big.txt'), 'x'.repeat(250_000));
    const r = await call('/files/read', { path: 'big.txt', limit: 1_000_000 });
    assert.equal(r.body.content.length, 200_000);
    assert.equal(r.body.totalChars, 250_000);
    assert.equal(r.body.truncated, true);
  });
  test('binary files are reported as binary', async () => {
    await fs.writeFile(path.join(root, 'bin.dat'), Buffer.from([1, 2, 0, 3]));
    assert.deepEqual((await call('/files/read', { path: 'bin.dat' })).body, { content: '', totalChars: 0, truncated: false, binary: true });
  });
  test('missing file is 400', async () => {
    assert.equal((await call('/files/read', { path: 'nope.txt' })).status, 400);
  });

  test('changed lists files modified since, .home/.cache as one entry, and delete removes them', async () => {
    await call('/files/write', { path: 'old.txt', content: 'old' });
    const past = new Date(Date.now() - 3600_000);
    await fs.utimes(path.join(root, 'old.txt'), past, past);
    const since = new Date(Date.now() - 1000).toISOString();
    await call('/files/write', { path: 'leak/data.json', content: '{}' });
    await call('/files/write', { path: '.home/.cache/pip/x', content: 'cache' });
    await call('/files/write', { path: '.home/.bashrc2', content: 'rc' });

    const r = await call('/files/changed', { since });
    assert.equal(r.status, 200);
    const paths = r.body.files.map((f: any) => f.path);
    assert.ok(paths.includes('leak/data.json'));
    assert.ok(paths.includes('.home/.bashrc2'));
    assert.ok(!paths.includes('old.txt'));
    assert.ok(paths.includes('.home/.cache'));
    assert.ok(!paths.some((p: string) => p.startsWith('.home/.cache/')));
    const f = r.body.files.find((x: any) => x.path === 'leak/data.json');
    assert.equal(f.size, 2);

    assert.equal((await call('/files/changed', { since: 'yesterday-ish' })).status, 400);

    const d = await call('/files/delete', { paths: ['leak/data.json', 'never-existed.txt'] });
    assert.deepEqual(d.body, { deleted: ['leak/data.json'] });
    assert.equal(existsSync(path.join(root, 'leak/data.json')), false);
    // The directory it left empty goes too; its name can carry data.
    assert.equal(existsSync(path.join(root, 'leak')), false);
  });
  test('deleting a symlink removes the link, not its target', async () => {
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(root, 'link2'));
    const d = await call('/files/delete', { paths: ['link2'] });
    assert.deepEqual(d.body, { deleted: ['link2'] });
    assert.equal(existsSync(path.join(outside, 'secret.txt')), true);
  });
  test('delete refuses the root and checks every path before deleting any', async () => {
    await call('/files/write', { path: 'keep.txt', content: 'k' });
    assert.equal((await call('/files/delete', { paths: ['.'] })).status, 400);
    assert.equal((await call('/files/delete', { paths: ['keep.txt', '../outside/secret.txt'] })).status, 400);
    assert.equal(existsSync(path.join(root, 'keep.txt')), true);
  });
});

async function raw(body: unknown, token: string | null = TOKEN) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const res = await fetch(url + '/files/raw', { method: 'POST', headers, body: JSON.stringify(body) });
  const bytes = Buffer.from(await res.arrayBuffer());
  return { status: res.status, type: res.headers.get('content-type'), length: res.headers.get('content-length'), bytes };
}

describe('files/raw', () => {
  test('streams a file\'s exact bytes with its length', async () => {
    const data = Buffer.concat([randomBytes(300_000), Buffer.from([0, 255, 0])]);
    await fs.writeFile(path.join(root, 'pic.png'), data);
    const r = await raw({ path: 'pic.png' });
    assert.equal(r.status, 200);
    assert.equal(r.type, 'application/octet-stream');
    assert.equal(r.length, String(data.length));
    assert.ok(r.bytes.equals(data));
  });
  test('an empty file is 200 with no bytes', async () => {
    await fs.writeFile(path.join(root, 'empty.bin'), '');
    const r = await raw({ path: 'empty.bin' });
    assert.equal(r.status, 200);
    assert.equal(r.bytes.length, 0);
  });
  test('needs the token', async () => {
    assert.equal((await raw({ path: 'pic.png' }, null)).status, 401);
  });
  test('a symlink inside the root is followed; one pointing outside is refused', async () => {
    await fs.writeFile(path.join(root, 'target.txt'), 'inside');
    await fs.symlink(path.join(root, 'target.txt'), path.join(root, 'in-link.txt'));
    assert.equal((await raw({ path: 'in-link.txt' })).bytes.toString(), 'inside');
    const r = await raw({ path: 'secret-link' });
    assert.equal(r.status, 400);
    assert.ok(!r.bytes.toString().includes('outside secret'));
    assert.equal((await raw({ path: '../outside/secret.txt' })).status, 400);
    assert.equal((await raw({ path: 'out-link/secret.txt' })).status, 400);
  });
  test('a directory, a missing file and no path are 400', async () => {
    await fs.mkdir(path.join(root, 'adir'), { recursive: true });
    for (const body of [{ path: 'adir' }, { path: '.' }, { path: 'nope.png' }, {}]) {
      const r = await raw(body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(typeof JSON.parse(r.bytes.toString()).error, 'string');
    }
  });
  test('a FIFO is refused at once instead of hanging', async () => {
    const fifo = path.join(root, 'pipe.png');
    await new Promise<void>((resolve, reject) => {
      const p = spawn('mkfifo', [fifo]);
      p.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`mkfifo exited ${code}`))));
      p.once('error', reject);
    });
    const r = await raw({ path: 'pipe.png' });
    assert.equal(r.status, 400);
    assert.match(JSON.parse(r.bytes.toString()).error, /not a file/);
  });
});

describe('exec', () => {
  test('runs bash -lc in the workspace with exit code and output', async () => {
    await fs.mkdir(path.join(root, 'sub'), { recursive: true });
    const r = await call('/exec', { command: 'pwd; echo err >&2; exit 3', cwd: 'sub' });
    assert.equal(r.status, 200);
    assert.equal(r.body.exitCode, 3);
    assert.equal(r.body.stdout.trim(), path.join(await fs.realpath(root), 'sub'));
    assert.equal(r.body.stderr, 'err\n');
    assert.equal(r.body.truncated, false);
    assert.equal(r.body.timedOut, false);
    assert.equal(r.body.cancelled, false);
    assert.equal(typeof r.body.durationMs, 'number');
  });
  test('the token is not in the command environment', async () => {
    const r = await call('/exec', { command: 'env; cat /proc/$$/environ | tr "\\0" "\\n"' });
    assert.equal(r.body.exitCode, 0);
    assert.ok(!r.body.stdout.includes('EXECD_TOKEN'));
    assert.ok(!r.body.stdout.includes(TOKEN));
  });
  test('stdout and stderr keep the last 20,000 characters', async () => {
    const r = await call('/exec', {
      command: "head -c 50000 /dev/zero | tr '\\0' a; echo END; head -c 30000 /dev/zero | tr '\\0' b >&2; echo ERR >&2",
    });
    assert.equal(r.body.stdout.length, 20_000);
    assert.ok(r.body.stdout.endsWith('aEND\n'));
    assert.equal(r.body.stderr.length, 20_000);
    assert.ok(r.body.stderr.endsWith('bERR\n'));
    assert.equal(r.body.truncated, true);
  });
  test('a timeout kills the command', async () => {
    const r = await call('/exec', { command: "bash -c 'echo $$ > t.pid; exec sleep 1010'", timeoutMs: 500 });
    assert.equal(r.body.timedOut, true);
    assert.equal(r.body.exitCode, null);
    assert.ok(r.body.durationMs < 4000, `took ${r.body.durationMs}`);
    assert.ok(await waitDead(await readPid('t.pid')));
  });
  test('cancel stops a running command; unknown id is ok:false', async () => {
    const pending = call('/exec', { command: "bash -c 'echo $$ > c.pid; exec sleep 1011'", id: 'run-1' });
    const pid = await readPid('c.pid');
    assert.deepEqual((await call('/exec/run-1/cancel')).body, { ok: true });
    const r = await pending;
    assert.equal(r.body.cancelled, true);
    assert.equal(r.body.exitCode, null);
    assert.ok(await waitDead(pid));
    assert.deepEqual((await call('/exec/nope/cancel')).body, { ok: false });
  });
  test('commands queue one at a time, and a queued one can be cancelled', async () => {
    await fs.rm(path.join(root, 'order.txt'), { force: true });
    const first = call('/exec', { command: 'sleep 0.6; echo first >> order.txt', id: 'q1' });
    await new Promise((r) => setTimeout(r, 100));
    const second = call('/exec', { command: 'echo second >> order.txt', id: 'q2' });
    const third = call('/exec', { command: 'echo third >> order.txt', id: 'q3' });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await call('/exec', { command: 'true', id: 'q2' })).status, 400, 'duplicate id refused');
    assert.deepEqual((await call('/exec/q3/cancel')).body, { ok: true });
    const [r1, r2, r3] = await Promise.all([first, second, third]);
    assert.equal(r1.body.exitCode, 0);
    assert.equal(r2.body.exitCode, 0);
    assert.equal(r3.body.cancelled, true);
    assert.equal(r3.body.durationMs, 0);
    assert.equal(await fs.readFile(path.join(root, 'order.txt'), 'utf8'), 'first\nsecond\n');
  });
  test('a client that disconnects cancels its command', async () => {
    const ac = new AbortController();
    const pending = call('/exec', { command: "bash -c 'echo $$ > d.pid; exec sleep 1012'" }, { signal: ac.signal }).catch(() => null);
    const pid = await readPid('d.pid');
    ac.abort();
    await pending;
    assert.ok(await waitDead(pid), 'process survived its client');
    // The queue is free again.
    assert.equal((await call('/exec', { command: 'echo free' })).body.stdout, 'free\n');
  });
});

describe('no background processes survive a command', () => {
  test('nohup, setsid and a double fork are all killed when the command returns', async () => {
    const r = await call('/exec', {
      command: [
        "nohup bash -c 'echo $$ > bg-nohup.pid; exec sleep 1001' >/dev/null 2>&1 &",
        "setsid bash -c 'echo $$ > bg-setsid.pid; exec sleep 1002' </dev/null >/dev/null 2>&1 &",
        "( bash -c 'echo $$ > bg-double.pid; exec sleep 1003' </dev/null >/dev/null 2>&1 & ) ",
        // holds our stdout pipe open: the exec must still return promptly
        "bash -c 'echo $$ > bg-pipe.pid; exec sleep 1004' &",
        'for f in bg-nohup bg-setsid bg-double bg-pipe; do while [ ! -s $f.pid ]; do sleep 0.02; done; done',
        'echo started',
      ].join('\n'),
      timeoutMs: 10_000,
    });
    assert.equal(r.body.exitCode, 0, r.body.stderr);
    assert.equal(r.body.stdout, 'started\n');
    assert.ok(r.body.durationMs < 5000, `took ${r.body.durationMs}`);
    for (const f of ['bg-nohup', 'bg-setsid', 'bg-double', 'bg-pipe']) {
      const pid = await readPid(`${f}.pid`);
      assert.ok(await waitDead(pid, 500), `${f} (pid ${pid}) survived`);
    }
  });
  test('a setsid orphan is really outside execd\'s process tree (sanity check of the test)', async () => {
    const r = await call('/exec', {
      command: "setsid bash -c 'echo $$ > tree.pid; cat /proc/$$/stat > tree.stat; exec sleep 1005' </dev/null >/dev/null 2>&1 & while [ ! -s tree.stat ]; do sleep 0.02; done; sleep 0.1",
    });
    assert.equal(r.body.exitCode, 0);
    const pid = await readPid('tree.pid');
    const stat = await fs.readFile(path.join(root, 'tree.stat'), 'utf8');
    const sid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[3]);
    assert.equal(sid, pid, 'setsid made a new session');
    assert.ok(await waitDead(pid, 500));
  });
});
