// Running commands: one at a time per container, queued, and every leftover process killed
// when a command ends, times out, is cancelled or its HTTP client goes away.
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { VictimOptions } from './procs.js';
import { killAll } from './procs.js';

export const OUTPUT_LIMIT = 20_000;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_TIMEOUT_MS = 600_000;

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
}

export interface ExecRequest {
  command: string;
  /** Absolute, already confined to the workspace. */
  cwd: string;
  timeoutMs: number;
  id?: string;
}

/** Keeps the last `limit` characters of a stream. */
class Tail {
  private buf = '';
  private decoder = new StringDecoder('utf8');
  cut = false;
  constructor(private limit: number) {}
  push(chunk: Buffer): void {
    this.buf += this.decoder.write(chunk);
    if (this.buf.length > this.limit * 2) this.trim();
  }
  private trim(): void {
    if (this.buf.length > this.limit) {
      this.buf = this.buf.slice(this.buf.length - this.limit);
      this.cut = true;
    }
  }
  value(): string {
    this.buf += this.decoder.end();
    this.trim();
    return this.buf;
  }
}

interface Job {
  req: ExecRequest;
  resolve: (r: ExecResult) => void;
  /** Set once the job runs; cancels it. */
  cancel?: () => void;
  cancelled: boolean;
}

export interface ExecutorOptions {
  env: NodeJS.ProcessEnv;
  kill: VictimOptions;
}

export class Executor {
  private queue: Job[] = [];
  private running: Job | null = null;

  constructor(private opts: ExecutorOptions) {}

  /** True while a job with this id is queued or running. */
  has(id: string): boolean {
    return this.running?.req.id === id || this.queue.some((j) => j.req.id === id);
  }

  /** Queues a command. The returned `cancel` is for a client that went away. */
  submit(req: ExecRequest): { result: Promise<ExecResult>; cancel: () => void } {
    let job!: Job;
    const result = new Promise<ExecResult>((resolve) => {
      job = { req, resolve, cancelled: false };
    });
    this.queue.push(job);
    this.pump();
    return { result, cancel: () => this.cancelJob(job) };
  }

  /** Cancels a running or queued command by id. False when there is none. */
  cancel(id: string): boolean {
    const job = this.running?.req.id === id ? this.running : this.queue.find((j) => j.req.id === id);
    if (!job) return false;
    this.cancelJob(job);
    return true;
  }

  private cancelJob(job: Job): void {
    if (job.cancelled) return;
    job.cancelled = true;
    const i = this.queue.indexOf(job);
    if (i >= 0) {
      this.queue.splice(i, 1);
      job.resolve({ exitCode: null, stdout: '', stderr: '', truncated: false, durationMs: 0, timedOut: false, cancelled: true });
    } else {
      job.cancel?.();
    }
  }

  private pump(): void {
    if (this.running) return;
    const job = this.queue.shift();
    if (!job) return;
    this.running = job;
    this.run(job)
      .then(job.resolve, (err: unknown) =>
        job.resolve({
          exitCode: null,
          stdout: '',
          stderr: `execd: ${err instanceof Error ? err.message : String(err)}`,
          truncated: false,
          durationMs: 0,
          timedOut: false,
          cancelled: job.cancelled,
        }),
      )
      .finally(() => {
        this.running = null;
        this.pump();
      });
  }

  private async run(job: Job): Promise<ExecResult> {
    const started = Date.now();
    const stdout = new Tail(OUTPUT_LIMIT);
    const stderr = new Tail(OUTPUT_LIMIT);
    let timedOut = false;
    let exitCode: number | null = null;

    // detached: bash leads its own session and process group.
    const child = spawn('bash', ['-lc', job.req.command], {
      cwd: job.req.cwd,
      env: this.opts.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (c: Buffer) => stdout.push(c));
    child.stderr.on('data', (c: Buffer) => stderr.push(c));

    const killEverything = () => killAll(this.opts.kill).catch(() => 0);

    const exited = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => {
        exitCode = code;
        resolve();
      });
    });
    // stdio closes once every process holding the pipes is gone.
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));

    const timer = setTimeout(() => {
      timedOut = true;
      void killEverything();
    }, job.req.timeoutMs);
    job.cancel = () => void killEverything();
    if (job.cancelled) void killEverything();

    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
    // The command is over: nothing it started may outlive it.
    await killEverything();
    // Something that escaped the kill (only possible in the host test scope) could hold the
    // pipes open forever; don't wait for it.
    const grace = new Promise<void>((resolve) => setTimeout(resolve, 2000).unref());
    await Promise.race([closed, grace]);
    child.stdout.destroy();
    child.stderr.destroy();

    const out = stdout.value();
    const err = stderr.value();
    return {
      exitCode: timedOut || job.cancelled ? null : exitCode,
      stdout: out,
      stderr: err,
      truncated: stdout.cut || stderr.cut,
      durationMs: Date.now() - started,
      timedOut,
      cancelled: job.cancelled,
    };
  }
}
