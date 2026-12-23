// Killing every process a command left behind. A process group kill misses `nohup`, `setsid`
// and double forks, so execd walks /proc instead.
//
// Scope `all` (the container default): every process except execd, its ancestors and PID 1.
// The container runs as one user, so execd may signal all of them.
//
// Scope `descendants` (tests on a shared host): only descendants of execd, plus processes
// whose environment carries this execd's random scope marker, which every command inherits.
// That catches setsid and double forks without ever touching an unrelated host process.
// A command that clears its environment (`env -i setsid ...`) escapes this scope; that only
// matters on a host, never in the container.
import { promises as fs } from 'node:fs';

export type KillScope = 'all' | 'descendants';

export interface ProcInfo {
  pid: number;
  ppid: number;
  uid: number;
  state: string;
  /** Present only when the scope needs it and /proc/<pid>/environ was readable. */
  environ?: string[];
}

export interface VictimOptions {
  scope: KillScope;
  selfPid: number;
  selfUid: number;
  /** `NAME=value` that marks processes started by this execd (descendants scope). */
  marker: string;
}

/** Parses /proc/<pid>/stat. The command name may contain spaces and parentheses. */
export function parseStat(stat: string): { state: string; ppid: number } | null {
  const close = stat.lastIndexOf(')');
  if (close < 0) return null;
  const fields = stat.slice(close + 2).split(' ');
  const ppid = Number(fields[1]);
  if (!fields[0] || !Number.isInteger(ppid)) return null;
  return { state: fields[0], ppid };
}

/** Parses the Uid: line of /proc/<pid>/status (real uid). */
export function parseUid(status: string): number | null {
  const m = /^Uid:\s+(\d+)/m.exec(status);
  return m ? Number(m[1]) : null;
}

/** The pids to SIGKILL, decided from a /proc listing alone (pure, testable). */
export function selectVictims(procs: ProcInfo[], opts: VictimOptions): number[] {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const ancestors = new Set<number>();
  for (let p = byPid.get(opts.selfPid); p && p.ppid > 0 && !ancestors.has(p.ppid); p = byPid.get(p.ppid)) {
    ancestors.add(p.ppid);
  }
  const descendsFromSelf = (pid: number): boolean => {
    const seen = new Set<number>();
    for (let p = byPid.get(pid); p && !seen.has(p.pid); p = byPid.get(p.ppid)) {
      seen.add(p.pid);
      if (p.ppid === opts.selfPid) return true;
    }
    return false;
  };
  const victims: number[] = [];
  for (const p of procs) {
    if (p.pid === opts.selfPid || p.pid === 1 || ancestors.has(p.pid)) continue;
    if (p.uid !== opts.selfUid) continue; // can't signal them anyway
    if (p.state === 'Z' || p.state === 'X') continue; // already dead, waiting to be reaped
    if (opts.scope === 'all' || descendsFromSelf(p.pid) || (p.environ?.includes(opts.marker) ?? false)) {
      victims.push(p.pid);
    }
  }
  return victims;
}

/** Reads the current process table. Processes that vanish while being read are skipped. */
export async function readProcs(withEnviron: boolean, procRoot = '/proc'): Promise<ProcInfo[]> {
  const out: ProcInfo[] = [];
  for (const name of await fs.readdir(procRoot)) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = parseStat(await fs.readFile(`${procRoot}/${name}/stat`, 'utf8'));
      const uid = parseUid(await fs.readFile(`${procRoot}/${name}/status`, 'utf8'));
      if (!stat || uid === null) continue;
      const info: ProcInfo = { pid: Number(name), ppid: stat.ppid, uid, state: stat.state };
      if (withEnviron) {
        try {
          info.environ = (await fs.readFile(`${procRoot}/${name}/environ`, 'utf8')).split('\0');
        } catch {
          // not readable (another user) or gone
        }
      }
      out.push(info);
    } catch {
      // the process exited while we read it
    }
  }
  return out;
}

/**
 * SIGKILLs every process in scope, walking /proc again until a round finds none, since a
 * process can fork between the walk and the kill. Returns how many were signalled.
 */
export async function killAll(opts: VictimOptions, rounds = 50): Promise<number> {
  let total = 0;
  for (let i = 0; i < rounds; i++) {
    const victims = selectVictims(await readProcs(opts.scope === 'descendants'), opts);
    if (victims.length === 0) return total;
    for (const pid of victims) {
      try {
        process.kill(pid, 'SIGKILL');
        total++;
      } catch {
        // already gone
      }
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  return total;
}
