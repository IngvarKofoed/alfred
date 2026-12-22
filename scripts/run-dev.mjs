// `npm run dev:auto`: runs `npm run dev` and keeps it on the latest main.
//
// Every ALFRED_POLL_SECONDS (default 30) it fetches origin's main and fast-forwards the
// checkout when it can. Whenever HEAD moves (a pull, or a local commit), it stops the dev
// servers, runs `npm ci` if package-lock.json changed, and starts them again. When this
// script itself changed, it hands over to the new version.
//
// Plain Node, no dependencies: it keeps running while the checkout changes under it.
// ALFRED_RUN_CMD overrides the command it runs (default: npm run dev).
import { execFile, spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = 'scripts/run-dev.mjs';
const POLL_MS = Number(process.env.ALFRED_POLL_SECONDS ?? 30) * 1000;
const RUN_CMD = process.env.ALFRED_RUN_CMD ?? 'npm run dev';
const RESTART_DELAY_MS = 5000;

const say = (line) => console.error(`[run-dev] ${new Date().toLocaleTimeString()} ${line}`);

/** Runs git in the repo; never rejects. */
function git(...args) {
  return new Promise((done) => {
    execFile('git', args, { cwd: root }, (error, stdout, stderr) => {
      done({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: String(stdout).trim(), err: String(stderr).trim() });
    });
  });
}

const head = async () => (await git('rev-parse', 'HEAD')).out;
const changed = async (from, to, path) => (await git('diff', '--quiet', from, to, '--', path)).code === 1;

/** Runs a command to completion with inherited output; resolves with its exit code. */
function run(command, args) {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd: root, stdio: 'inherit' });
    child.on('error', () => done(1));
    child.on('close', (code) => done(code ?? 1));
  });
}

// --- The dev servers, in their own process group so the whole tree can be stopped. ---

let child = null;
let stopping = false;
let restartTimer = null;

function clearRestart() {
  clearTimeout(restartTimer);
  restartTimer = null;
}

function start() {
  clearRestart();
  if (child) return; // never run two copies: the second would fight the first for the ports
  say(`Starting: ${RUN_CMD}`);
  stopping = false;
  const proc = spawn(RUN_CMD, { cwd: root, stdio: 'inherit', shell: true, detached: true });
  child = proc;
  proc.on('exit', (code, signal) => {
    if (child !== proc) return;
    child = null;
    if (stopping) return;
    say(`The dev servers exited (${signal ?? code}). Restarting in ${RESTART_DELAY_MS / 1000}s.`);
    restartTimer = setTimeout(() => !shuttingDown && start(), RESTART_DELAY_MS);
  });
}

/** Signals the dev servers' process group; false once no process is left in it. */
function signalGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stops the dev servers and resolves once the whole process group is gone, not just its
 * leader: vite and the backend must have released their ports before the next start.
 */
function stop() {
  clearRestart();
  const proc = child;
  if (!proc) return Promise.resolve();
  stopping = true;
  signalGroup(proc.pid, 'SIGTERM');
  const forceAt = Date.now() + 10_000;
  return new Promise((done) => {
    const poll = setInterval(() => {
      const alive = signalGroup(proc.pid, 0);
      if (alive && Date.now() < forceAt + 5_000) {
        if (Date.now() >= forceAt) signalGroup(proc.pid, 'SIGKILL');
        return;
      }
      if (alive) say('Some dev server processes would not stop; carrying on.');
      clearInterval(poll);
      if (child === proc) child = null;
      done();
    }, 100);
  });
}

let shuttingDown = false;
let handover = null; // the newer version of this script, once handed over to
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, async () => {
    if (handover) {
      // The newer version owns the dev servers; pass the signal on and exit with it.
      handover.kill(signal);
      return;
    }
    if (shuttingDown) return;
    shuttingDown = true;
    await stop();
    process.exit(0);
  });
}

// --- Watching main. ---

let lastRefusal = '';
/** Says why the checkout can't be updated, once per distinct reason. */
function refuse(reason) {
  if (reason !== lastRefusal) say(`Not updating from origin: ${reason}`);
  lastRefusal = reason;
}

/** Fetches origin's main and fast-forwards to it when that is safe. */
async function pull() {
  if ((await git('remote', 'get-url', 'origin')).code !== 0) return refuse('no origin remote.');
  const fetched = await git('fetch', '--quiet', 'origin', 'main');
  if (fetched.code !== 0) return refuse(`fetch failed: ${fetched.err.split('\n').pop()}`);
  const branch = await git('symbolic-ref', '--short', 'HEAD');
  if (branch.out !== 'main') return refuse(`the checkout is on ${branch.out || 'a detached HEAD'}, not main.`);
  const behind = (await git('merge-base', '--is-ancestor', 'HEAD', 'origin/main')).code === 0;
  const ahead = (await git('merge-base', '--is-ancestor', 'origin/main', 'HEAD')).code === 0;
  if (ahead) return (lastRefusal = ''); // up to date, or local commits not pushed yet
  if (!behind) return refuse("local main and origin's main have diverged. Merge or rebase by hand.");
  const status = await git('status', '--porcelain', '--untracked-files=no');
  if (status.out !== '') return refuse('the checkout has uncommitted changes.');
  const merged = await git('merge', '--ff-only', '--quiet', 'origin/main');
  if (merged.code !== 0) return refuse(`git refused the fast-forward: ${(merged.err || merged.out).split('\n')[0]}`);
  lastRefusal = '';
  say("Pulled origin's main.");
}

let current = await head();
let busy = false;

async function tick() {
  if (busy || shuttingDown) return;
  busy = true;
  try {
    await pull();
    const next = await head();
    if (next === current) return;
    say(`main moved: ${current.slice(0, 7)} → ${next.slice(0, 7)}. Restarting.`);
    await stop();
    if (await changed(current, next, 'package-lock.json')) {
      say('package-lock.json changed: running npm ci.');
      if ((await run('npm', ['ci'])) !== 0) say('npm ci failed. Starting anyway; fix it and commit again.');
    }
    if (await changed(current, next, SCRIPT)) {
      say('This script changed: handing over to the new version.');
      shuttingDown = true;
      handover = spawn(process.execPath, [join(root, SCRIPT)], { cwd: root, stdio: 'inherit' });
      handover.on('error', () => process.exit(1));
      handover.on('close', (code, signal) => process.exit(code ?? (signal ? 0 : 1)));
      return;
    }
    current = next;
    start();
  } finally {
    busy = false;
  }
}

say(`Watching main every ${POLL_MS / 1000}s (HEAD ${current.slice(0, 7)}).`);
start();
setInterval(() => void tick(), POLL_MS);
