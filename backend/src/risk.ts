/**
 * Tool risk levels (docs/specs/2026-12-22-tool-risk-and-approvals.md, ARCHITECTURE.md §5). Each
 * Alfred tool declares its level here, per action where one tool does several things. An agent's
 * `toolRisk` can only raise a level. A `consequential` call never runs without the user's
 * approval. The level is computed in code at call time, so nothing the model reads can lower it.
 */
import { summarizeBrowser } from './browser/names.js';
import { summarizeWorkspace } from './computer/workspace.js';
import type { Agent, RiskLevel } from './db/schema.js';

export type { RiskLevel };

export const RISK_LEVELS: readonly RiskLevel[] = ['read', 'write-local', 'consequential'];

const rank = (l: RiskLevel) => RISK_LEVELS.indexOf(l);

export function stricter(a: RiskLevel, b: RiskLevel): RiskLevel {
  return rank(a) >= rank(b) ? a : b;
}

export function isRiskLevel(v: unknown): v is RiskLevel {
  return typeof v === 'string' && (RISK_LEVELS as readonly string[]).includes(v);
}

export type RiskEntry = {
  /** The default level, shown in settings: the lowest the tool ever has. */
  level: RiskLevel;
  describe: string;
  /** The level of one call, when it depends on the input. */
  risk?: (input: unknown) => RiskLevel;
};

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

type Entry = RiskEntry;

/** A browser action's level: consequential when the agent declares it so (best effort, ARCHITECTURE §5). */
const declared = (base: RiskLevel) => (input: unknown): RiskLevel => (obj(input).consequential === true ? 'consequential' : base);

/** Every Alfred tool, plus the tools of registered connectors. A tool missing here counts as consequential. */
export const TOOL_RISK: Record<string, Entry> = {
  fetch_page: { level: 'read', describe: 'Reads a web page.' },
  search_history: { level: 'read', describe: 'Searches the conversation history.' },
  list_tasks: { level: 'read', describe: 'Lists the agent\'s scheduled tasks.' },
  memory: {
    level: 'read',
    describe: 'Reads its memory files; writing them is write-local.',
    risk: (input) => (obj(input).command === 'view' ? 'read' : 'write-local'),
  },
  create_task: { level: 'write-local', describe: 'Creates a scheduled task.' },
  update_task: { level: 'write-local', describe: 'Changes a scheduled task (schedule, notes, pause, resume).' },
  cancel_task: { level: 'write-local', describe: 'Cancels a scheduled task.' },
  notify_user: { level: 'write-local', describe: 'Sends you a message and push notification from a task run.' },
  // The computer (docs/specs/2026-12-23-agent-computers.md). After private data, workspace_exec is
  // consequential: that raise is in runner.ts levelOf, with the other lockdown levels.
  workspace_list: { level: 'read', describe: 'Lists a directory in its computer\'s workspace.' },
  workspace_read: { level: 'read', describe: 'Reads a file in its computer\'s workspace.' },
  workspace_write: { level: 'write-local', describe: 'Writes a file in its computer\'s workspace.' },
  // Returns no content to the model, only the image's id and size (docs/specs/2026-12-23-workspace-files.md).
  workspace_show: { level: 'read', describe: 'Shows you an image from its computer\'s workspace in the chat.' },
  workspace_exec: { level: 'write-local', describe: 'Runs a shell command on its computer; needs approval after private data was read.' },
  // The browser (docs/specs/2026-12-23-agent-browser.md). A click, type or key the agent declares
  // consequential is consequential here; the lockdown raises after private data (navigate, type,
  // Enter) are in runner.ts levelOf, next to fetch_page.
  browser_navigate: { level: 'read', describe: 'Opens a web page in its browser; needs approval after private data was read.' },
  browser_snapshot: { level: 'read', describe: 'Reads the current page of its browser.' },
  browser_click: { level: 'read', describe: 'Clicks in its browser; needs approval when it declares the click consequential.', risk: declared('read') },
  browser_type: {
    level: 'write-local',
    describe: 'Types into a field in its browser; needs approval when declared consequential or after private data was read.',
    risk: declared('write-local'),
  },
  browser_press: { level: 'read', describe: 'Presses a named key in its browser; needs approval when declared consequential.', risk: declared('read') },
  browser_tabs: { level: 'read', describe: 'Lists, opens, selects and closes tabs in its browser.' },
  browser_request_takeover: { level: 'read', describe: 'Asks you, with a push, to take over its browser (e.g. to sign in).' },
  browser_show_user: { level: 'read', describe: 'Puts an "Open browser" button in the chat, so you can look at its browser.' },
};

/** Tools the provider runs itself: always `read`, never gated; only web access turns them off. */
export const PROVIDER_TOOLS: Record<string, { describe: string }> = {
  web_search: { describe: 'Searches the web (run by the provider, can\'t require approval).' },
  url_context: { describe: 'Reads web pages (run by Google, can\'t require approval).' },
};

/** Which connector each connector tool belongs to (docs/specs/2026-12-23-connectors.md). */
const TOOL_CONNECTOR: Record<string, string> = {};

/**
 * Adds a connector's tools to the registry. Throws on a name that is taken, or one that doesn't
 * start with the connector's kind: renaming a tool later would orphan its overrides and approvals.
 */
export function addConnectorRisk(kind: string, entries: Record<string, RiskEntry>): void {
  for (const name of Object.keys(entries)) {
    if (!name.startsWith(`${kind}_`)) throw new Error(`Connector tool ${name} must start with "${kind}_".`);
    if (Object.hasOwn(TOOL_RISK, name) || Object.hasOwn(PROVIDER_TOOLS, name)) throw new Error(`Duplicate tool name ${name} (connector ${kind}).`);
  }
  for (const [name, e] of Object.entries(entries)) {
    TOOL_RISK[name] = e;
    TOOL_CONNECTOR[name] = kind;
  }
}

/** The connector kind a tool belongs to, if it is a connector tool. */
export function connectorKindOf(toolName: string): string | undefined {
  return Object.hasOwn(TOOL_CONNECTOR, toolName) ? TOOL_CONNECTOR[toolName] : undefined;
}

export type ToolInfo = { name: string; level: RiskLevel; description: string; gateable: boolean; connector?: string };

/** The registry for the settings UI (`GET /api/tools`). */
export function toolList(): ToolInfo[] {
  return [
    ...Object.entries(TOOL_RISK).map(([name, e]) => ({
      name,
      level: e.level,
      description: e.describe,
      gateable: true,
      ...(TOOL_CONNECTOR[name] ? { connector: TOOL_CONNECTOR[name] } : {}),
    })),
    ...Object.entries(PROVIDER_TOOLS).map(([name, e]) => ({ name, level: 'read' as const, description: e.describe, gateable: false })),
  ];
}

/**
 * The level of this call: the strictest of the tool's level for this input and the agent's
 * override. Unknown tools are consequential, so a tool forgotten in the registry fails closed.
 */
export function effectiveRisk(agent: Pick<Agent, 'toolRisk'>, toolName: string, input: unknown): RiskLevel {
  if (Object.hasOwn(PROVIDER_TOOLS, toolName)) return 'read';
  const entry = Object.hasOwn(TOOL_RISK, toolName) ? TOOL_RISK[toolName] : undefined;
  if (!entry) return 'consequential';
  let level = entry.risk ? entry.risk(input) : entry.level;
  const override = (agent.toolRisk ?? {})[toolName];
  if (isRiskLevel(override)) level = stricter(level, override);
  return level;
}

/** Why a toolRisk map can't be saved, or undefined when it can. Overrides may only raise a level. */
export function checkToolRisk(map: Record<string, unknown>): string | undefined {
  for (const [name, level] of Object.entries(map)) {
    if (Object.hasOwn(PROVIDER_TOOLS, name)) return `${name} is run by the provider and can't require approval.`;
    if (!Object.hasOwn(TOOL_RISK, name)) return `Unknown tool "${name}".`;
    if (!isRiskLevel(level)) return `"${String(level)}" isn't a risk level (read, write-local, consequential).`;
    const def = TOOL_RISK[name]!.level;
    if (rank(level) < rank(def)) return `${name} can't be lowered below its default level, ${def}.`;
  }
  return undefined;
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const clip = (s: string, n = 80) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The approval card's plain line. The raw input is always shown in full below it. */
export function summarize(toolName: string, input: unknown): string {
  const o = obj(input);
  const title = str(o.title);
  const when = str(o.scheduleText);
  switch (toolName) {
    case 'create_task':
      return `Create task "${clip(title ?? '?')}"${when ? ` — ${clip(when)}` : ''}`;
    case 'update_task': {
      const what = [title && `title "${clip(title)}"`, when && `schedule ${clip(when)}`, str(o.status), o.notes !== undefined && 'notes', o.instructions !== undefined && 'instructions']
        .filter(Boolean)
        .join(', ');
      return `Change task ${str(o.id) ?? '?'}${what ? `: ${what}` : ''}`;
    }
    case 'cancel_task':
      return `Cancel task ${str(o.id) ?? '?'}`;
    case 'notify_user':
      return `Send you: "${clip(str(o.message) ?? '', 120)}"`;
    case 'fetch_page':
      return `Read ${str(o.url) ?? 'a web page'}`;
    case 'search_history':
      return `Search the conversation for "${clip(str(o.query) ?? '')}"`;
    case 'list_tasks':
      return 'List its tasks';
    case 'memory': {
      const cmd = str(o.command) ?? '?';
      const path = str(o.path) ?? '';
      if (cmd === 'view') return `View memory ${path}`.trim();
      if (cmd === 'rename') return `Rename memory file ${path} to ${str(o.new_path) ?? '?'}`;
      if (cmd === 'delete') return `Delete memory file ${path}`;
      return `Change memory file ${path} (${cmd})`;
    }
    default:
      return summarizeWorkspace(toolName, input) ?? summarizeBrowser(toolName, input) ?? `Use the tool ${toolName}`;
  }
}
