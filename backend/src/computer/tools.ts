/**
 * The workspace tools (docs/specs/2026-12-23-agent-computers.md), plus `workspace_show` in chat
 * (docs/specs/2026-12-23-workspace-files.md). They call the container's execution service, and
 * set and check the workspace taint:
 * - list, read, show and exec in a locked workspace set `privateSeen` before they run (file names,
 *   sizes and errors can carry data too); exec is also gated before it runs, in runner.ts `levelOf`;
 * - a write or exec while `privateSeen` is set locks the workspace;
 * - exec and read output is untrusted content (memory guard).
 */
import { randomUUID } from 'node:crypto';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { Describer } from '../connectors/connections.js';
import { db } from '../db/client.js';
import { shownFiles } from '../db/schema.js';
import { alfredOnly, withNotes } from '../notes.js';
import { canMixTools } from '../tools.js';
import type { ExecResult, RawFile } from './execd.js';
import { checkImage, extensionOf, IMAGE_TYPES, SHOW_MAX_BYTES, SHOW_MAX_SVG_BYTES } from './files.js';
import { computers } from './manager.js';
import { execCard, workspacePath } from './workspace.js';

export type WorkspaceFlags = { untrusted: { seen: boolean }; priv: { seen: boolean } };

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const OUTSIDE = (p: string) => alfredOnly({ error: `${p} is outside /workspace. Paths are relative to /workspace, or absolute under it.` });

/** A `client()` error: the fixed "turned off" and "starting" texts are Alfred's; "has a problem: <Docker error>" isn't. */
const clientError = (c: { error: string }) => (c.error.startsWith('The computer has a problem') ? c : alfredOnly(c));

export const DEFAULT_TIMEOUT_S = 60;
export const MAX_TIMEOUT_S = 600;

/** Whether the agent's workspace is locked; the lock makes the answer private before the call runs. */
async function checkLock(agentId: string, flags: WorkspaceFlags): Promise<void> {
  if (await computers.current.locked(agentId)) flags.priv.seen = true;
}

/** Locks the workspace when private data may reach it through this call. */
async function taint(agentId: string, flags: WorkspaceFlags): Promise<void> {
  if (flags.priv.seen) await computers.current.markPrivate(agentId);
}

/** What the model gets from a command. */
export function execOutput(r: ExecResult, timeoutS: number): Record<string, unknown> {
  const notes: string[] = [];
  if (r.timedOut) notes.push(`The command timed out after ${timeoutS} s and was killed.`);
  if (r.truncated) notes.push('Output was cut: stdout and stderr each keep their last 20,000 characters.');
  const outside = {
    exitCode: r.exitCode,
    stdout: r.stdout,
    stderr: r.stderr,
    durationMs: r.durationMs,
    ...(r.timedOut ? { timedOut: true } : {}),
  };
  return notes.length ? withNotes(outside, { note: notes.join(' ') }) : outside;
}

/** The whole file, or undefined when it's bigger than max (the stream is then cut). */
export async function readCapped(file: RawFile, max: number): Promise<Buffer | undefined> {
  if (file.size > max) {
    file.stream.destroy();
    return undefined;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of file.stream) {
      total += (chunk as Buffer).length;
      if (total > max) return undefined;
      chunks.push(chunk as Buffer);
    }
  } finally {
    file.stream.destroy();
  }
  return Buffer.concat(chunks);
}

const SHOWABLE = Object.keys(IMAGE_TYPES).map((e) => `.${e}`).join(', ');

/**
 * @param opts.show adds `workspace_show`: chat only, since a task run doesn't post into the chat.
 */
export function workspaceTools(agentId: string, flags: WorkspaceFlags, opts: { show?: boolean } = {}): ToolSet {
  const client = async () => computers.current.client(agentId);

  const show = tool({
    description:
      'Shows the user an image from your workspace in this chat, under your answer. Use it whenever you have made an image the user should see (a chart, a plot, a picture). ' +
      `Images only: ${SHOWABLE}, at most 10 MB (SVG 2 MB). You don't see the image yourself; you get back its size.`,
    inputSchema: z.object({
      path: z.string().min(1).max(4_000).describe('The image, relative to /workspace or absolute under it'),
      caption: z.string().max(200).optional().describe('A short caption shown under the image'),
    }),
    execute: async ({ path, caption }, { abortSignal }) => {
      const abs = workspacePath(path);
      if (!abs) return OUTSIDE(path);
      if (!Object.hasOwn(IMAGE_TYPES, extensionOf(abs))) return { error: `Only images can be shown: ${SHOWABLE}.` };
      // Its size and errors are facts about the files: a locked workspace makes the answer private.
      await checkLock(agentId, flags);
      const c = await client();
      if ('error' in c) return c;
      const svg = extensionOf(abs) === 'svg';
      try {
        const file = await c.client.raw(path, abortSignal);
        const bytes = await readCapped(file, svg ? SHOW_MAX_SVG_BYTES : SHOW_MAX_BYTES);
        if (!bytes) return { error: svg ? 'Too big to show (max 2 MB for SVG); make a smaller image.' : 'Too big to show (max 10 MB); make a smaller image.' };
        const image = checkImage(abs, bytes);
        if ('error' in image) return image;
        const [row] = await db
          .insert(shownFiles)
          .values({ agentId, path: abs, mime: image.mime, size: bytes.length, width: image.width ?? null, height: image.height ?? null, caption: caption ?? null, bytes })
          .returning({ id: shownFiles.id });
        return {
          shown: abs,
          fileId: row!.id,
          ...(image.width !== undefined ? { width: image.width, height: image.height } : {}),
          note: 'The user now sees this image in the chat, under your answer.',
        };
      } catch (err) {
        if (abortSignal?.aborted) throw err;
        return { error: errorText(err) };
      }
    },
  });

  return {
    ...(opts.show ? { workspace_show: show } : {}),
    workspace_list: tool({
      description: 'Lists a directory in your workspace (/workspace on your computer). Without a path, lists /workspace.',
      inputSchema: z.object({ path: z.string().max(4_000).optional().describe('Directory, relative to /workspace or absolute under it') }),
      execute: async ({ path }, { abortSignal }) => {
        if (!workspacePath(path)) return OUTSIDE(path!);
        await checkLock(agentId, flags);
        const c = await client();
        if ('error' in c) return clientError(c);
        try {
          const r = await c.client.list(path, abortSignal);
          return { path: workspacePath(path), entries: r.entries };
        } catch (err) {
          if (abortSignal?.aborted) throw err;
          return { error: errorText(err) };
        }
      },
    }),

    workspace_read: tool({
      description:
        'Reads a text file in your workspace. Returns at most 200,000 characters per call; use offset and limit (in characters) to read on. Binary files are reported as binary.',
      inputSchema: z.object({
        path: z.string().min(1).max(4_000),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(200_000).optional(),
      }),
      execute: async ({ path, offset, limit }, { abortSignal }) => {
        if (!workspacePath(path)) return OUTSIDE(path);
        await checkLock(agentId, flags);
        const c = await client();
        if ('error' in c) return clientError(c);
        try {
          const r = await c.client.read({ path, ...(offset !== undefined ? { offset } : {}), ...(limit !== undefined ? { limit } : {}) }, abortSignal);
          flags.untrusted.seen = true;
          if (r.binary) return withNotes({ path, binary: true, totalChars: r.totalChars }, { note: 'This is a binary file; its content isn\'t shown.' });
          const from = offset ?? 0;
          const outside = { path, content: r.content, totalChars: r.totalChars };
          return r.truncated
            ? withNotes(outside, { note: `Showing characters ${from}–${from + r.content.length} of ${r.totalChars}. Read on with offset ${from + r.content.length}.` })
            : outside;
        } catch (err) {
          if (abortSignal?.aborted) throw err;
          return { error: errorText(err) };
        }
      },
    }),

    workspace_write: tool({
      description: 'Creates or replaces a file in your workspace with the given text. Missing directories are created.',
      inputSchema: z.object({ path: z.string().min(1).max(4_000), content: z.string().max(1_000_000) }),
      execute: async ({ path, content }, { abortSignal }) => {
        if (!workspacePath(path)) return OUTSIDE(path);
        await taint(agentId, flags);
        const c = await client();
        if ('error' in c) return c;
        try {
          const r = await c.client.write({ path, content }, abortSignal);
          return { path, ok: r.ok, bytes: r.bytes };
        } catch (err) {
          if (abortSignal?.aborted) throw err;
          return { error: errorText(err) };
        }
      },
    }),

    workspace_exec: tool({
      description:
        'Runs a shell command on your computer with `bash -lc`, in /workspace unless cwd says otherwise. Bash, Python 3, Node.js, git, ripgrep and jq are installed, and it has internet access. ' +
        'Commands run one at a time; when a command ends, every process it started is killed, so nothing runs in the background. ' +
        `Timeout ${DEFAULT_TIMEOUT_S} s by default, at most ${MAX_TIMEOUT_S} s. Returns the exit code, stdout and stderr (each cut to its last 20,000 characters).`,
      inputSchema: z.object({
        command: z.string().min(1).max(100_000),
        cwd: z.string().max(4_000).optional().describe('Working directory, relative to /workspace or absolute under it'),
        timeout: z.number().int().min(1).max(MAX_TIMEOUT_S).optional().describe('Seconds'),
      }),
      execute: async ({ command, cwd, timeout }, { abortSignal }) => {
        if (cwd !== undefined && !workspacePath(cwd)) return OUTSIDE(cwd);
        await checkLock(agentId, flags);
        await taint(agentId, flags);
        const c = await client();
        if ('error' in c) return clientError(c);
        if (abortSignal?.aborted) throw abortSignal.reason ?? new Error('aborted');
        const id = randomUUID();
        const timeoutS = timeout ?? DEFAULT_TIMEOUT_S;
        // A Stop or an expired run kills the command (execd kills every process it started).
        const cancel = () => void c.client.cancel(id).catch(() => {});
        abortSignal?.addEventListener('abort', cancel, { once: true });
        try {
          const r = await c.client.exec({ command, ...(cwd !== undefined ? { cwd } : {}), timeoutMs: timeoutS * 1000, id }, abortSignal);
          if (r.cancelled) {
            if (abortSignal?.aborted) throw abortSignal.reason ?? new Error('aborted');
            return alfredOnly({ error: 'The command was cancelled.' });
          }
          flags.untrusted.seen = true;
          return execOutput(r, timeoutS);
        } catch (err) {
          if (abortSignal?.aborted) throw err;
          return { error: errorText(err) };
        } finally {
          abortSignal?.removeEventListener('abort', cancel);
        }
      },
    }),
  };
}

/** Adds the locked-down exec card to a describer (connectors describe their own calls). */
export function withExecCard(describe: Describer | undefined): Describer {
  return (toolName, input, signal) => (toolName === 'workspace_exec' ? Promise.resolve(execCard(input)) : describe?.(toolName, input, signal));
}

/** The workspace lock check the runner's gate uses. */
export const workspaceGate = (agentId: string) => ({ locked: () => computers.current.locked(agentId) });

/** Whether an answer of this agent gets the computer: it's on, and the model can mix our tools with the provider's. */
export async function computerOn(agent: { id: string; provider: string; model: string }): Promise<boolean> {
  return canMixTools(agent.provider, agent.model) && (await computers.current.enabled(agent.id));
}
