// `npm run dev:auto`: builds the app, serves the build, and keeps it on the latest main.
//
// At startup it builds both workspaces into `dist-next`, swaps that in as `dist`, and starts
// the servers: the backend (`npm start -w backend`) and the frontend
// (`npm run preview -w frontend`, i.e. `vite preview`), each in its own process group. If
// either exits on its own, the other is stopped and both start again after 5 s.
//
// Every ALFRED_POLL_SECONDS (default 30) it fetches origin's main and fast-forwards the
// checkout when it can. Whenever HEAD moves (a pull, or a local commit), it builds the new
// version into `dist-next` while the old servers keep serving, then stops them, swaps the
// build in and starts them again. A failed build stops the servers and starts nothing until
// HEAD moves again. When package-lock.json changed, it stops the servers before `npm ci`;
// when this script itself changed, it stops them and hands over to the new version, which
// builds at its own startup.
//
// Plain Node, no dependencies: it keeps running while the checkout changes under it.
// ALFRED_RUN_CMD, when set, replaces the server pair with that one shell command (for
// testing with a dummy); the TLS certificate step is skipped then.
import { execFile, spawn } from 'node:child_process';
import { renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = 'scripts/run-dev.mjs';
const POLL_MS = Number(process.env.ALFRED_POLL_SECONDS ?? 30) * 1000;
const RUN_CMD = process.env.ALFRED_RUN_CMD;
const SERVERS = RUN_CMD
  ? [{ name: 'server', command: RUN_CMD }]
  : [
      { name: 'backend', command: 'npm start -w backend' },
      { name: 'frontend', command: 'npm run preview -w frontend' },
    ];
const WORKSPACES = ['backend', 'frontend'];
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

/** Signals a process group; false once no process is left in it. */
function signalGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}

let task = null; // the one-off command running now (build, npm ci, cert), stopped on shutdown

/**
 * Runs a command to completion with inherited output, in its own process group so a shutdown
 * can stop its whole tree (npm → tsc/vite); resolves with its exit code.
 */
function run(command, args) {
  return new Promise((done) => {
    const proc = spawn(command, args, { cwd: root, stdio: 'inherit', detached: true });
    task = proc;
    const finish = (code) => {
      if (task === proc) task = null;
      done(code);
    };
    proc.on('error', () => finish(1));
    proc.on('close', (code) => finish(code ?? 1));
  });
}

// --- Building into dist-next, and swapping it in. ---

/** Builds both workspaces into `dist-next`, backend first; false on the first failure. */
async function build() {
  for (const ws of WORKSPACES) {
    // A leftover from an interrupted build would carry stale files: tsc never cleans its out-dir.
    rmSync(join(root, ws, 'dist-next'), { recursive: true, force: true });
  }
  for (const ws of WORKSPACES) {
    say(`Building ${ws}.`);
    const code = await run('npm', ['run', 'build', '-w', ws, '--', '--outDir', 'dist-next']);
    if (shuttingDown) return false;
    if (code !== 0) {
      say(`Building ${ws} failed (exit ${code}).`);
      return false;
    }
  }
  return true;
}

/** Replaces each `dist` with its `dist-next`; false if that failed. Only call while the servers are stopped. */
function swap() {
  try {
    for (const ws of WORKSPACES) {
      rmSync(join(root, ws, 'dist'), { recursive: true, force: true });
      renameSync(join(root, ws, 'dist-next'), join(root, ws, 'dist'));
    }
    return true;
  } catch (error) {
    say(`Swapping the build in failed: ${error.message}. Not starting.`);
    return false;
  }
}

// --- The servers, each in its own process group so its whole tree can be stopped. ---

let children = []; // the running server processes
let stopping = false; // set while stopping them, so their exits aren't taken for crashes
let stopPromise = null;
let startPromise = null;
let restartTimer = null;
let epoch = 0; // bumped by every deliberate stop, so a pending crash restart is dropped

function clearRestart() {
  clearTimeout(restartTimer);
  restartTimer = null;
}

/** Starts the servers, unless they are already running. */
function start() {
  clearRestart();
  if (!startPromise) startPromise = doStart().finally(() => (startPromise = null));
  return startPromise;
}

async function doStart() {
  if (children.length) return; // never run two copies: the second would fight the first for the ports
  if (!RUN_CMD && (await run('node', ['scripts/dev-cert.mjs'])) !== 0) {
    say('dev-cert failed; starting anyway.');
  }
  if (shuttingDown || children.length) return;
  stopping = false;
  for (const { name, command } of SERVERS) {
    say(`Starting the ${name}: ${command}`);
    const proc = spawn(command, { cwd: root, stdio: 'inherit', shell: true, detached: true });
    children.push(proc);
    proc.on('exit', (code, signal) => {
      if (stopping || !children.includes(proc)) return;
      void crashed(name, signal ?? code);
    });
  }
}

/** One server exited on its own: stop the rest, then start them all again after a delay. */
async function crashed(name, how) {
  const others = SERVERS.length > 1 ? ' Stopping the others and restarting' : ' Restarting';
  say(`The ${name} exited (${how}).${others} in ${RESTART_DELAY_MS / 1000}s.`);
  const at = epoch;
  await stopServers();
  if (at !== epoch || shuttingDown) return; // a deliberate stop came in meanwhile; it decides
  restartTimer = setTimeout(() => !shuttingDown && void start(), RESTART_DELAY_MS);
}

/** Stops the servers on purpose: no crash restart follows. */
function stop() {
  epoch++;
  clearRestart();
  return stopServers();
}

/**
 * Stops every server and resolves once each process group is gone, not just its leader:
 * vite and the backend must have released their ports before the next start.
 */
function stopServers() {
  if (!stopPromise) stopPromise = doStopServers().finally(() => (stopPromise = null));
  return stopPromise;
}

async function doStopServers() {
  if (startPromise) await startPromise; // let a start in progress finish, then stop what it started
  const procs = children;
  if (!procs.length) return;
  stopping = true;
  for (const proc of procs) signalGroup(proc.pid, 'SIGTERM');
  const forceAt = Date.now() + 10_000;
  await new Promise((done) => {
    const poll = setInterval(() => {
      const alive = procs.filter((proc) => signalGroup(proc.pid, 0));
      if (alive.length && Date.now() < forceAt + 5_000) {
        if (Date.now() >= forceAt) for (const proc of alive) signalGroup(proc.pid, 'SIGKILL');
        return;
      }
      if (alive.length) say('Some server processes would not stop; carrying on.');
      clearInterval(poll);
      done();
    }, 100);
  });
  children = children.filter((proc) => !procs.includes(proc));
}

let shuttingDown = false;
let handover = null; // the newer version of this script, once handed over to
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, async () => {
    if (handover) {
      // The newer version owns the servers; pass the signal on and exit with it.
      handover.kill(signal);
      return;
    }
    if (shuttingDown) return;
    shuttingDown = true;
    if (task) signalGroup(task.pid, 'SIGTERM'); // a build or npm ci in progress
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
    say(`main moved: ${current.slice(0, 7)} → ${next.slice(0, 7)}.`);
    if (await changed(current, next, 'package-lock.json')) {
      say('package-lock.json changed: stopping the servers and running npm ci.');
      await stop();
      if (shuttingDown) return;
      if ((await run('npm', ['ci'])) !== 0) say('npm ci failed. Building anyway; fix it and commit again.');
      if (shuttingDown) return;
    }
    if (await changed(current, next, SCRIPT)) {
      say('This script changed: stopping the servers and handing over to the new version.');
      await stop();
      if (shuttingDown) return;
      shuttingDown = true;
      handover = spawn(process.execPath, [join(root, SCRIPT)], { cwd: root, stdio: 'inherit' });
      handover.on('error', () => process.exit(1));
      handover.on('close', (code, signal) => process.exit(code ?? (signal ? 0 : 1)));
      return;
    }
    say(children.length ? 'Building the new version; the old one keeps serving.' : 'Building the new version.');
    const built = await build();
    if (shuttingDown) return;
    current = next;
    if (!built) {
      say('Build failed: stopping the servers. Waiting for main to move.');
      await stop();
      return;
    }
    say('Build done: restarting the servers on it.');
    await stop();
    if (shuttingDown) return;
    if (swap()) await start();
  } finally {
    busy = false;
  }
}

say(`Watching main every ${POLL_MS / 1000}s (HEAD ${current.slice(0, 7)}).`);
setInterval(() => void tick(), POLL_MS);
busy = true; // no tick until the startup build is done
try {
  if (await build()) {
    if (!shuttingDown && swap()) await start();
  } else if (!shuttingDown) {
    say('Build failed; not starting. Waiting for main to move.');
  }
} finally {
  busy = false;
}
