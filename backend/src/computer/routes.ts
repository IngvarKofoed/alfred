/**
 * The file routes (docs/specs/2026-12-23-workspace-files.md): images shown in chat, served from
 * Postgres, and the Files dialog's listing, preview and download, served through execd while the
 * computer is running. Every file response has a fixed content type from the allowlist and the
 * security headers in files.ts; nothing is sniffed and nothing can run script.
 */
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { db } from '../db/client.js';
import { shownFiles } from '../db/schema.js';
import { ExecdError, type ExecdClient } from './execd.js';
import { disposition, FILE_SECURITY_HEADERS, fileType } from './files.js';
import { ComputerError, computers } from './manager.js';
import { workspacePath } from './workspace.js';

type FindAgent = (id: string) => Promise<{ id: string } | undefined>;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** execd's 400 (bad path, not found, not a file) stays a 400; it being unreachable is a 502. */
function execdFailure(reply: FastifyReply, err: unknown) {
  if (err instanceof ExecdError && err.status === 400) return reply.code(400).send({ error: err.message });
  return reply.code(502).send({ error: errorText(err) });
}

/** The path as an absolute path under /workspace, or a 400. */
function pathOf(reply: FastifyReply, p: string | undefined, required: boolean): string | undefined {
  if (required && (p === undefined || p.trim() === '')) {
    void reply.code(400).send({ error: 'path is required' });
    return undefined;
  }
  const abs = workspacePath(p);
  if (!abs) void reply.code(400).send({ error: `${p} is outside /workspace.` });
  return abs;
}

/** The running computer's client, or a 409 when it isn't running. */
async function running(reply: FastifyReply, agentId: string): Promise<ExecdClient | undefined> {
  try {
    return await computers.current.runningClient(agentId);
  } catch (err) {
    if (!(err instanceof ComputerError)) throw err;
    void reply.code(err.code).send({ error: err.message });
    return undefined;
  }
}

export function fileRoutes(app: FastifyInstance, findAgent: FindAgent): void {
  /** An image `workspace_show` stored: only this agent's rows, never anything else. */
  app.get<{ Params: { id: string; fileId: string } }>('/api/agents/:id/shown/:fileId', async (req, reply) => {
    const agent = await findAgent(req.params.id);
    if (!agent || !z.uuid().safeParse(req.params.fileId).success) return reply.code(404).send({ error: 'Not found' });
    const [row] = await db
      .select({ mime: shownFiles.mime, bytes: shownFiles.bytes })
      .from(shownFiles)
      .where(and(eq(shownFiles.id, req.params.fileId), eq(shownFiles.agentId, agent.id)));
    if (!row) return reply.code(404).send({ error: 'Not found' });
    return reply
      .headers({
        ...FILE_SECURITY_HEADERS,
        'content-type': row.mime,
        'content-length': String(row.bytes.length),
        'cache-control': 'private, max-age=31536000, immutable',
      })
      .send(row.bytes);
  });

  /** Lists a directory of the running computer's workspace. */
  app.get<{ Params: { id: string }; Querystring: { path?: string } }>('/api/agents/:id/computer/files', async (req, reply) => {
    const agent = await findAgent(req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Agent not found' });
    const path = pathOf(reply, req.query.path, false);
    if (!path) return reply;
    const client = await running(reply, agent.id);
    if (!client) return reply;
    try {
      const r = await client.list(path);
      return { path, entries: r.entries, truncated: Boolean(r.truncated) };
    } catch (err) {
      return execdFailure(reply, err);
    }
  });

  /**
   * A file of the running computer's workspace: its bytes, typed from the allowlist; or with
   * `text=1`, its text through execd `files/read` (200,000 characters at most) as JSON.
   */
  app.get<{ Params: { id: string }; Querystring: { path?: string; download?: string; text?: string } }>(
    '/api/agents/:id/computer/file',
    async (req, reply) => {
      const agent = await findAgent(req.params.id);
      if (!agent) return reply.code(404).send({ error: 'Agent not found' });
      const path = pathOf(reply, req.query.path, true);
      if (!path) return reply;
      if (path === '/workspace') return reply.code(400).send({ error: 'not a file: /workspace' });
      const client = await running(reply, agent.id);
      if (!client) return reply;
      if (req.query.text === '1') return text(reply, client, path);
      return bytes(reply, client, path, req.query.download === '1');
    },
  );
}

async function text(reply: FastifyReply, client: ExecdClient, path: string) {
  try {
    const r = await client.read({ path });
    void reply.header('cache-control', 'no-store');
    return { path, content: r.content, totalChars: r.totalChars, truncated: r.truncated, binary: r.binary };
  } catch (err) {
    return execdFailure(reply, err);
  }
}

/** No size cap: the stream ends when the file does. */
async function bytes(reply: FastifyReply, client: ExecdClient, path: string, download: boolean) {
  // The browser going away aborts the upstream request, so execd stops reading the file.
  const upstream = new AbortController();
  reply.raw.once('close', () => {
    if (!reply.raw.writableFinished) upstream.abort();
  });
  let file;
  try {
    file = await client.raw(path, upstream.signal);
  } catch (err) {
    if (upstream.signal.aborted) return reply;
    return execdFailure(reply, err);
  }
  const type = fileType(path);
  const attach = download || type.kind === 'other';
  return reply
    .headers({
      ...FILE_SECURITY_HEADERS,
      'content-type': type.mime,
      'content-length': String(file.size),
      'cache-control': 'no-store',
      'content-disposition': disposition(attach ? 'attachment' : 'inline', path),
    })
    .send(file.stream);
}
