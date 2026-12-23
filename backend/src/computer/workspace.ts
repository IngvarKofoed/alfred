/**
 * Pure helpers for the workspace tools (docs/specs/2026-12-23-agent-computers.md): their names,
 * paths, activity rows and the locked-down exec card. No database or Docker here, so the activity
 * collector and the risk registry can import it.
 */
import { posix } from 'node:path';

export const WORKSPACE_ROOT = '/workspace';
export const WORKSPACE_TOOLS = ['workspace_list', 'workspace_read', 'workspace_write', 'workspace_exec', 'workspace_show'] as const;
export type WorkspaceTool = (typeof WORKSPACE_TOOLS)[number];

export function isWorkspaceTool(name: unknown): name is WorkspaceTool {
  return typeof name === 'string' && (WORKSPACE_TOOLS as readonly string[]).includes(name);
}

/** Tools whose output counts as untrusted content (commands can fetch anything). */
export const isUntrustedWorkspaceTool = (name: unknown) => name === 'workspace_exec' || name === 'workspace_read';

/**
 * The absolute path under /workspace, or undefined when it would leave it. execd checks again
 * with symlinks resolved; this only stops the obvious cases early, with a clear error.
 */
export function workspacePath(p: string | undefined): string | undefined {
  if (p === undefined || p.trim() === '') return WORKSPACE_ROOT;
  if (p.includes('\0')) return undefined;
  const abs = posix.resolve(WORKSPACE_ROOT, p);
  return abs === WORKSPACE_ROOT || abs.startsWith(`${WORKSPACE_ROOT}/`) ? abs : undefined;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

/** The working directory a command runs in, as shown on its card. */
export const execCwd = (input: unknown) => workspacePath(str(obj(input).cwd)) ?? String(obj(input).cwd);

/** The plain line for a workspace call (approval cards and the approvals list). */
export function summarizeWorkspace(toolName: string, input: unknown): string | undefined {
  const o = obj(input);
  switch (toolName) {
    case 'workspace_exec': {
      const command = str(o.command) ?? '';
      const first = command.split('\n')[0] ?? '';
      const line = first.length > 120 ? `${first.slice(0, 119)}…` : first;
      return `Run: ${line}${command.includes('\n') && first.length <= 120 ? ' …' : ''}`;
    }
    case 'workspace_write':
      return `Write ${str(o.path) ?? '?'} in the workspace`;
    case 'workspace_read':
      return `Read ${str(o.path) ?? '?'} in the workspace`;
    case 'workspace_list':
      return `List ${str(o.path) || WORKSPACE_ROOT}`;
    case 'workspace_show':
      return `Show ${str(o.path) ?? '?'} in the chat`;
    default:
      return undefined;
  }
}

/** The card for a locked-down command: the exact command and its working directory. */
export function execCard(input: unknown): { summary: string; details: Record<string, string> } {
  return {
    summary: summarizeWorkspace('workspace_exec', input)!,
    details: { Command: str(obj(input).command) ?? '', 'Working directory': execCwd(input) },
  };
}

export type WorkspaceActivity = {
  label: 'Ran' | 'Wrote' | 'Read' | 'Listed' | 'Showed';
  detail: string;
  exitCode?: number;
  /** Showed: the `shown_files` row the chat draws under the row (docs/specs/2026-12-23-workspace-files.md). */
  fileId?: string;
  /** Showed: shown under the image as plain text. */
  caption?: string;
};

/** The activity row of a workspace call: "Ran: <command> — exit N", "Wrote: <path>", … */
export function workspaceActivity(toolName: string, input: unknown, output: unknown): WorkspaceActivity | undefined {
  const o = obj(input);
  switch (toolName) {
    case 'workspace_exec': {
      const exitCode = obj(output).exitCode;
      return { label: 'Ran', detail: (str(o.command) ?? '').slice(0, 80), ...(typeof exitCode === 'number' ? { exitCode } : {}) };
    }
    case 'workspace_write':
      return { label: 'Wrote', detail: str(o.path) ?? '' };
    case 'workspace_read':
      return { label: 'Read', detail: str(o.path) ?? '' };
    case 'workspace_list':
      return { label: 'Listed', detail: str(o.path) || WORKSPACE_ROOT };
    case 'workspace_show': {
      const fileId = str(obj(output).fileId);
      const caption = str(o.caption);
      return { label: 'Showed', detail: str(o.path) ?? '', ...(fileId ? { fileId } : {}), ...(caption ? { caption } : {}) };
    }
    default:
      return undefined;
  }
}
