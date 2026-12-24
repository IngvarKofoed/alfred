/**
 * The browser control lease (docs/specs/2026-12-23-agent-browser.md, ARCHITECTURE §4): per agent,
 * in memory, `none` after a restart. The agent holds it only for the length of one browser tool
 * call; calls run one at a time per agent, so a chat answer and a task run take turns. While the
 * user holds it, agent calls fail at once with USER_HAS_CONTROL: no run ever waits for the user.
 */

export type LeaseHolder = 'none' | 'agent' | 'user';
export type EndReason = 'idle' | 'left';
/** `ended`: why the user's lease last ended by itself, until the next Take Control. */
export type LeaseState = { holder: LeaseHolder; since: string | null; expiresAt: string | null; ended: { reason: EndReason; at: string } | null };
export type TakeoverSource = 'chat' | 'task';

export const USER_HAS_CONTROL = 'The user has control of the browser. Tell them, or ask them to finish and return control; don\'t retry until then.';
export const AGENT_BUSY = 'The agent is still busy in the browser; try again';

/** An agent call made while the user holds the lease (or got it while the call waited). */
export class UserHasControl extends Error {
  constructor() {
    super(USER_HAS_CONTROL);
  }
}

/** Take Control waited too long for the agent's current call. */
export class LeaseBusy extends Error {
  constructor() {
    super(AGENT_BUSY);
  }
}

type Waiter = { resolve: () => void; reject: (err: Error) => void };

type Entry = {
  holder: LeaseHolder;
  since: number | null;
  /** An agent call is running. */
  active: boolean;
  agentWaiters: Waiter[];
  userWaiters: Waiter[];
  /** The user's lease: when it started and the last reported input. */
  userSince: number;
  lastActivity: number;
  timer?: NodeJS.Timeout;
  /** An open request from browser_request_takeover, until the user takes and returns control. */
  takeover: TakeoverSource | null;
  /** How long the user last had control; the next agent call re-inspects instead of acting. */
  noteMs: number | null;
  /** Called when the user gains or loses the lease (the VNC proxy closes its socket). */
  listeners: Set<() => void>;
  /** Open Browser views (VNC sockets): while none is open, the user's lease ends after leaveGraceMs. */
  viewers: number;
  leaveTimer?: NodeJS.Timeout;
  /** Why the user's lease last ended by itself; cleared by Take Control, Return Control and reset. */
  ended: { reason: EndReason; at: number } | null;
};

export type LeaseOptions = {
  /** Control returns by itself after this long without input (default 10 minutes). */
  idleMs?: number;
  /** Take Control waits this long for the agent's current call (default 60 s). */
  takeWaitMs?: number;
  /** Control returns this long after the last Browser view closed (default 30 s). */
  leaveGraceMs?: number;
  now?: () => number;
};

/**
 * Called when the user's lease ends: `requested` is the open takeover request's source, if any;
 * `reason` is `returned` (Return Control), `idle` (inactivity) or `left` (no Browser view open for
 * leaveGraceMs).
 */
export type ReturnHook = (agentId: string, info: { requested: TakeoverSource | null; reason: 'returned' | EndReason; ms: number }) => void;

export function createLeases(opts: LeaseOptions = {}) {
  const idleMs = opts.idleMs ?? 10 * 60_000;
  const takeWaitMs = opts.takeWaitMs ?? 60_000;
  const leaveGraceMs = opts.leaveGraceMs ?? 30_000;
  const now = opts.now ?? Date.now;
  const entries = new Map<string, Entry>();
  let onReturn: ReturnHook | undefined;

  function entry(agentId: string): Entry {
    let e = entries.get(agentId);
    if (!e) {
      e = { holder: 'none', since: null, active: false, agentWaiters: [], userWaiters: [], userSince: 0, lastActivity: 0, takeover: null, noteMs: null, listeners: new Set(), viewers: 0, ended: null };
      entries.set(agentId, e);
    }
    return e;
  }

  const fire = (e: Entry) => {
    for (const l of [...e.listeners]) {
      try {
        l();
      } catch {
        // a listener's failure doesn't stop the others
      }
    }
  };

  function arm(agentId: string, e: Entry) {
    clearTimeout(e.timer);
    e.timer = setTimeout(() => giveBack(agentId, 'idle'), Math.max(0, e.lastActivity + idleMs - now()));
    e.timer.unref?.();
  }

  function armLeave(agentId: string, e: Entry) {
    clearTimeout(e.leaveTimer);
    e.leaveTimer = setTimeout(() => giveBack(agentId, 'left'), leaveGraceMs);
    e.leaveTimer.unref?.();
  }

  function grantUser(agentId: string, e: Entry) {
    e.holder = 'user';
    e.since = now();
    e.userSince = e.since;
    e.lastActivity = e.since;
    e.ended = null;
    arm(agentId, e);
    // Taken with no Browser view connected (between reconnects, or the tab died during the take).
    if (e.viewers === 0) armLeave(agentId, e);
    // Calls queued behind the agent's last one don't run now.
    for (const w of e.agentWaiters.splice(0)) w.reject(new UserHasControl());
    for (const w of e.userWaiters.splice(0)) w.resolve();
    fire(e);
  }

  function release(agentId: string, e: Entry) {
    e.active = false;
    if (e.holder === 'agent') {
      e.holder = 'none';
      e.since = now();
    }
    if (e.userWaiters.length) return grantUser(agentId, e);
    const next = e.agentWaiters.shift();
    if (next) {
      e.active = true;
      e.holder = 'agent';
      e.since = now();
      next.resolve();
    }
  }

  /** Ends the user's lease. Returns whether the user held it. */
  function giveBack(agentId: string, reason: 'returned' | EndReason): boolean {
    const e = entries.get(agentId);
    if (!e || e.holder !== 'user') return false;
    clearTimeout(e.timer);
    e.timer = undefined;
    clearTimeout(e.leaveTimer);
    e.leaveTimer = undefined;
    e.ended = reason === 'returned' ? null : { reason, at: now() };
    e.holder = 'none';
    e.since = now();
    const ms = now() - e.userSince;
    e.noteMs = ms;
    const requested = e.takeover;
    e.takeover = null;
    fire(e);
    onReturn?.(agentId, { requested, reason, ms });
    return true;
  }

  return {
    setReturnHook(hook: ReturnHook | undefined) {
      onReturn = hook;
    },

    state(agentId: string): LeaseState {
      const e = entries.get(agentId);
      if (!e) return { holder: 'none', since: null, expiresAt: null, ended: null };
      return {
        holder: e.holder,
        since: e.since === null ? null : new Date(e.since).toISOString(),
        expiresAt: e.holder === 'user' ? new Date(e.lastActivity + idleMs).toISOString() : null,
        ended: e.ended && { reason: e.ended.reason, at: new Date(e.ended.at).toISOString() },
      };
    },

    takeoverRequested(agentId: string): boolean {
      return Boolean(entries.get(agentId)?.takeover);
    },

    /** The agents with an open takeover request (for the app icon badge). */
    takeoverRequests(): string[] {
      return [...entries].filter(([, e]) => e.takeover).map(([id]) => id);
    },

    requestTakeover(agentId: string, source: TakeoverSource): void {
      entry(agentId).takeover = source;
    },

    /**
     * Runs one agent browser call holding the lease; calls of one agent run one at a time.
     * Throws UserHasControl when the user holds the lease, or takes it while this call waits.
     */
    async runAgent<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
      const e = entry(agentId);
      if (e.holder === 'user') throw new UserHasControl();
      if (e.active || e.userWaiters.length) {
        await new Promise<void>((resolve, reject) => e.agentWaiters.push({ resolve, reject }));
      } else {
        e.active = true;
        e.holder = 'agent';
        e.since = now();
      }
      try {
        return await fn();
      } finally {
        release(agentId, e);
      }
    },

    /** Take Control: waits for the agent's current call (at most takeWaitMs), then grants `user`. */
    async take(agentId: string): Promise<void> {
      const e = entry(agentId);
      if (e.holder === 'user') {
        e.lastActivity = now();
        arm(agentId, e);
        return;
      }
      if (!e.active) return grantUser(agentId, e);
      let timer: NodeJS.Timeout | undefined;
      const w: Waiter = { resolve: () => {}, reject: () => {} };
      try {
        await new Promise<void>((resolve, reject) => {
          w.resolve = resolve;
          w.reject = reject;
          e.userWaiters.push(w);
          timer = setTimeout(() => {
            const i = e.userWaiters.indexOf(w);
            if (i >= 0) e.userWaiters.splice(i, 1);
            reject(new LeaseBusy());
          }, takeWaitMs);
        });
      } finally {
        clearTimeout(timer);
      }
    },

    /** Return Control. Returns whether the user held the lease. */
    giveBack(agentId: string): boolean {
      return giveBack(agentId, 'returned');
    },

    /** The user's pointer or key input: restarts the inactivity timeout. */
    activity(agentId: string): void {
      const e = entries.get(agentId);
      if (e?.holder !== 'user') return;
      e.lastActivity = now();
      arm(agentId, e);
    },

    /** How long the user last had control, once: the next agent call re-inspects the page. */
    takeNote(agentId: string): number | null {
      const e = entries.get(agentId);
      if (!e || e.noteMs === null) return null;
      const ms = e.noteMs;
      e.noteMs = null;
      return ms;
    },

    /**
     * A Browser view is connected (one VNC socket); call the returned function (idempotent) when it
     * disconnects. When the last one closes while the user holds the lease, it ends after
     * leaveGraceMs unless a view connects again.
     */
    present(agentId: string): () => void {
      const e = entry(agentId);
      e.viewers++;
      clearTimeout(e.leaveTimer);
      e.leaveTimer = undefined;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        e.viewers--;
        if (e.viewers === 0 && e.holder === 'user') armLeave(agentId, e);
      };
    },

    /** Calls cb whenever the user gains or loses the lease. Returns the unsubscribe. */
    onUserChange(agentId: string, cb: () => void): () => void {
      const e = entry(agentId);
      e.listeners.add(cb);
      return () => e.listeners.delete(cb);
    },

    /**
     * The browser went away (turned off, restarted, reset, agent deleted): the user's lease ends
     * without the chat resuming, and any note or request is dropped.
     */
    reset(agentId: string): void {
      const e = entries.get(agentId);
      if (!e) return;
      clearTimeout(e.timer);
      e.timer = undefined;
      clearTimeout(e.leaveTimer);
      e.leaveTimer = undefined;
      e.ended = null;
      const hadUser = e.holder === 'user';
      if (hadUser) {
        e.holder = 'none';
        e.since = now();
      }
      e.takeover = null;
      e.noteMs = null;
      if (hadUser) fire(e);
    },

    /** Agent delete: everything about it goes. */
    forget(agentId: string): void {
      this.reset(agentId);
      const e = entries.get(agentId);
      if (e && !e.active && !e.listeners.size && e.viewers === 0) entries.delete(agentId);
    },
  };
}

export type Leases = ReturnType<typeof createLeases>;

/** The backend's leases; tests replace them. */
export const leases: { current: Leases } = { current: createLeases() };

export function setLeases(l: Leases): void {
  leases.current = l;
}
