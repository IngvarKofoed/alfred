/**
 * The client for the execution service inside an agent's container (agent/execd/,
 * docs/specs/2026-12-23-agent-computers.md). Every request carries the container's bearer token.
 */
import type { Readable } from 'node:stream';
import { Agent, fetch, request } from 'undici';

export type ExecResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
};
export type FileEntry = { name: string; type: string; size: number; modifiedAt: string };
export type ReadResult = { content: string; totalChars: number; truncated: boolean; binary: boolean };
export type ChangedFile = { path: string; size: number; modifiedAt: string };

/** execd answered with an error, or couldn't be reached. */
export class ExecdError extends Error {
  constructor(
    message: string,
    /** The HTTP status, or undefined when execd couldn't be reached. */
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Requests that don't run a command get this long. */
const SHORT_MS = 60_000;

/**
 * execd answers /exec only when the command ends (up to 10 minutes, plus the queue). undici's
 * default 300 s headers and body timeouts would cut that off; each call has its own deadline instead.
 */
const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });

/**
 * File streams (`files/raw`): a connect and headers timeout, but no total deadline, so a large
 * download runs as long as it needs. The body timeout is between chunks, not for the whole body.
 */
const RAW_CONNECT_MS = 10_000;
const RAW_HEADERS_MS = 30_000;
const RAW_IDLE_MS = 120_000;
const streamDispatcher = new Agent({ connect: { timeout: RAW_CONNECT_MS }, headersTimeout: RAW_HEADERS_MS, bodyTimeout: RAW_IDLE_MS });

/** A file's bytes from execd: its size when opened, and the stream. Destroy it when done early. */
export type RawFile = { size: number; stream: Readable };

export function execdClient(baseUrl: string, token: string) {
  async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
    const signals = [AbortSignal.timeout(opts.timeoutMs ?? SHORT_MS), ...(opts.signal ? [opts.signal] : [])];
    let res: Awaited<ReturnType<typeof fetch>>;
    try {
      res = await fetch(`${baseUrl}${path}`, {
        dispatcher,
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.any(signals),
      });
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      const cause = (err as { cause?: { code?: string; message?: string } }).cause;
      throw new ExecdError(`The computer can't be reached (${cause?.code ?? cause?.message ?? (err instanceof Error ? err.message : String(err))}).`);
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = {};
    }
    if (!res.ok) {
      const e = (json as { error?: unknown }).error;
      throw new ExecdError(typeof e === 'string' ? e : `The computer answered ${res.status}.`, res.status);
    }
    return json as T;
  }

  /** Streams a regular file. Errors before the body (bad path, not a file) throw ExecdError. */
  async function raw(path: string, signal?: AbortSignal): Promise<RawFile> {
    let res: Awaited<ReturnType<typeof request>>;
    try {
      res = await request(`${baseUrl}/files/raw`, {
        dispatcher: streamDispatcher,
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ path }),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      const e = err as { code?: string; message?: string; cause?: { code?: string } };
      throw new ExecdError(`The computer can't be reached (${e.cause?.code ?? e.code ?? e.message ?? String(err)}).`);
    }
    if (res.statusCode !== 200) {
      let e: unknown;
      try {
        e = ((await res.body.json()) as { error?: unknown }).error;
      } catch {
        // not JSON
      }
      throw new ExecdError(typeof e === 'string' ? e : `The computer answered ${res.statusCode}.`, res.statusCode);
    }
    const size = Number(res.headers['content-length']);
    if (!Number.isSafeInteger(size) || size < 0) {
      res.body.destroy();
      throw new ExecdError('The computer sent a file without a length.');
    }
    return { size, stream: res.body };
  }

  return {
    health: (signal?: AbortSignal) => call<{ ok: boolean }>('GET', '/health', undefined, { signal, timeoutMs: 5_000 }),
    /** Runs one command. execd queues commands, so the wait includes other commands ahead of it. */
    exec: (req: { command: string; cwd?: string; timeoutMs?: number; id: string }, signal?: AbortSignal) =>
      call<ExecResult>('POST', '/exec', req, { signal, timeoutMs: (req.timeoutMs ?? 60_000) + 30 * 60_000 }),
    cancel: (id: string) => call<unknown>('POST', `/exec/${encodeURIComponent(id)}/cancel`, {}, { timeoutMs: 10_000 }),
    list: (path: string | undefined, signal?: AbortSignal) => call<{ entries: FileEntry[]; truncated?: boolean }>('POST', '/files/list', path === undefined ? {} : { path }, { signal }),
    read: (req: { path: string; offset?: number; limit?: number }, signal?: AbortSignal) => call<ReadResult>('POST', '/files/read', req, { signal }),
    raw,
    write: (req: { path: string; content: string }, signal?: AbortSignal) => call<{ ok: boolean; bytes: number }>('POST', '/files/write', req, { signal }),
    changed: (since: Date) => call<{ files: ChangedFile[]; truncated?: boolean }>('POST', '/files/changed', { since: since.toISOString() }),
    delete: (paths: string[]) => call<{ deleted: string[] | number }>('POST', '/files/delete', { paths }),
  };
}

export type ExecdClient = ReturnType<typeof execdClient>;
