// HTTP front of execd. Contract: docs/specs/2026-12-23-agent-computers.md and the backend's
// computer client. JSON in and out, except /files/raw, which answers with the file's bytes;
// errors are { error } (400 for a bad path or input).
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import { DEFAULT_TIMEOUT_MS, Executor, MAX_TIMEOUT_MS } from './exec.js';
import * as files from './files.js';
import { BadRequest, resolveFollow } from './paths.js';
import type { KillScope } from './procs.js';

const MAX_BODY = 20 * 1024 * 1024;

export interface ExecdOptions {
  token: string;
  /** Workspace root; realpath'd at start. */
  root: string;
  killScope: KillScope;
  /** Environment for commands. EXECD_TOKEN is always removed. */
  env: NodeJS.ProcessEnv;
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.destroyed) return;
  const json = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json) });
  res.end(json);
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'request body too large');
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BadRequest('body is not valid JSON');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new BadRequest('body must be a JSON object');
  return body as Record<string, unknown>;
}

function authorized(req: http.IncomingMessage, token: Buffer): boolean {
  const h = req.headers.authorization;
  if (typeof h !== 'string' || !h.startsWith('Bearer ')) return false;
  const given = Buffer.from(h.slice(7));
  return given.length === token.length && timingSafeEqual(given, token);
}

export async function createExecd(opts: ExecdOptions): Promise<http.Server> {
  if (!opts.token) throw new Error('EXECD_TOKEN is required');
  const root = await fs.realpath(opts.root);
  const token = Buffer.from(opts.token);
  const marker = `EXECD_SCOPE=${randomBytes(16).toString('hex')}`;
  const env: NodeJS.ProcessEnv = { ...opts.env };
  delete env.EXECD_TOKEN;
  env.EXECD_SCOPE = marker.slice('EXECD_SCOPE='.length);
  const executor = new Executor({
    env,
    kill: { scope: opts.killScope, selfPid: process.pid, selfUid: process.getuid?.() ?? 0, marker },
  });

  const exec = async (body: Record<string, unknown>, res: http.ServerResponse) => {
    const { command, id } = body;
    if (typeof command !== 'string' || command.trim() === '') throw new BadRequest('command must be a non-empty string');
    if (id !== undefined && (typeof id !== 'string' || id === '' || id.length > 200)) throw new BadRequest('id must be a non-empty string');
    if (id !== undefined && executor.has(id)) throw new BadRequest(`an exec with id ${id} is already queued or running`);
    let timeoutMs = DEFAULT_TIMEOUT_MS;
    if (body.timeoutMs !== undefined) {
      if (typeof body.timeoutMs !== 'number' || !Number.isFinite(body.timeoutMs) || body.timeoutMs <= 0) {
        throw new BadRequest('timeoutMs must be a positive number');
      }
      timeoutMs = Math.min(Math.round(body.timeoutMs), MAX_TIMEOUT_MS);
    }
    const cwd = await resolveFollow(root, body.cwd ?? '.');
    const st = await fs.stat(cwd).catch(() => null);
    if (!st?.isDirectory()) throw new BadRequest(`cwd is not a directory: ${String(body.cwd)}`);

    const job = executor.submit({ command, cwd, timeoutMs, id: id as string | undefined });
    // A client that goes away cancels its command (and so kills what it left running).
    const onClose = () => {
      if (!res.writableFinished) job.cancel();
    };
    res.once('close', onClose);
    const result = await job.result;
    send(res, 200, result);
  };

  /** Streams a regular file's bytes; the length is the size when opened, so a growing file can't run on. */
  const raw = async (body: Record<string, unknown>, res: http.ServerResponse) => {
    const { fh, size } = await files.openRaw(root, body);
    if (res.destroyed) return void (await fh.close());
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': size });
    if (size === 0) {
      await fh.close();
      return void res.end();
    }
    const stream = fh.createReadStream({ start: 0, end: size - 1 });
    stream.on('error', () => res.destroy());
    // A file that shrank meanwhile ends early: cut the response, so the client sees it incomplete.
    let sent = 0;
    stream.on('data', (c) => (sent += (c as Buffer).length));
    stream.on('end', () => {
      if (sent < size) res.destroy();
    });
    res.once('close', () => stream.destroy());
    stream.pipe(res);
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://execd');
      const route = `${req.method} ${url.pathname}`;
      if (route === 'GET /health') return send(res, 200, { ok: true });
      if (!authorized(req, token)) return send(res, 401, { error: 'unauthorized' });
      if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
      const body = await readJson(req);
      const cancel = /^\/exec\/([^/]+)\/cancel$/.exec(url.pathname);
      if (cancel) return send(res, 200, { ok: executor.cancel(decodeURIComponent(cancel[1]!)) });
      switch (url.pathname) {
        case '/exec':
          return exec(body, res);
        case '/files/list':
          return send(res, 200, await files.list(root, body));
        case '/files/read':
          return send(res, 200, await files.read(root, body));
        case '/files/raw':
          return raw(body, res);
        case '/files/write':
          return send(res, 200, await files.write(root, body));
        case '/files/changed':
          return send(res, 200, await files.changed(root, body));
        case '/files/delete':
          return send(res, 200, await files.remove(root, body));
        default:
          return send(res, 404, { error: 'not found' });
      }
    })().catch((err: unknown) => {
      if (err instanceof BadRequest) return send(res, 400, { error: err.message });
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') return send(res, 400, { error: `permission denied` });
      if (code === 'ELOOP') return send(res, 400, { error: 'too many symlinks, or the path is a symlink' });
      send(res, 500, { error: err instanceof Error ? err.message : String(err) });
    });
  });
  // Commands may run for 10 minutes; don't let Node time the request out first.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  return server;
}
