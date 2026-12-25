/**
 * Email over IMAP and SMTP (docs/specs/2026-12-23-email-connector.md): `imapflow` for IMAP,
 * `mailparser` for parsing, `nodemailer` for composing and SMTP. The server settings are
 * non-secret `settings`; only the password is in the encrypted credentials.
 *
 * - Folders are the resources. A folder ticked `read` may be searched and read; `organize` may be
 *   marked, moved out of, deleted from and used as a move destination. Sending is a separate
 *   switch. Trash and Sent are Alfred's own destinations (delete, the Sent copy).
 * - Reading never changes the mailbox: folders are opened read-only (EXAMINE) and fetched with
 *   BODY.PEEK.
 * - Send, reply, move and delete are consequential. Their cards are built in code: send and
 *   reply from the exact message Alfred will send, parsed back; move and delete from a lookup of
 *   each message. Every check runs in `describeCall` and again in `execute`.
 * - Delete moves to the chosen Trash and never expunges. Without MOVE, a move is COPY + \Deleted
 *   + UID EXPUNGE of just those UIDs (UIDPLUS); a server with neither is refused.
 * - Encryption is required: implicit TLS or STARTTLS with a valid certificate. `none` (plain) is
 *   accepted only for localhost, for tests.
 * - A connection is opened per call and closed after.
 */
import { randomUUID } from 'node:crypto';
import { tool, type ToolSet } from 'ai';
import { ImapFlow, type FetchMessageObject, type MessageStructureObject } from 'imapflow';
import { type AddressObject, type ParsedMail, simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import addressparser from 'nodemailer/lib/addressparser';
import MailComposer from 'nodemailer/lib/mail-composer';
import { z } from 'zod';
import { cleanText } from '../invisible.js';
import { alfredOnly } from '../notes.js';
import { isoInZone, localDateOf, parseTimestamp, timeZone } from '../time.js';
import { type CallDescription, type ConnectionContext, type Connector, ConnectorError, type Resource } from './types.js';

export const KIND = 'email';
const NAME = 'Email';
export const MAX_RESULTS = 50;
export const DEFAULT_RESULTS = 20;
export const MAX_IDS = 50;
export const MAX_TEXT = 20_000;
export const SNIPPET = 200;
const MAX_RECIPIENTS = 50;
const MAX_SEND_TEXT = 100_000;
/** Larger messages aren't read whole. */
const MAX_READ_BYTES = 25 * 1024 * 1024;
/** Text parts larger than this get no snippet in search results. */
const MAX_SNIPPET_PART = 256 * 1024;
const TIMEOUT_MS = 15_000;
const SOCKET_TIMEOUT_MS = 60_000;

export const LOGIN_REFUSED = 'Login refused: check the username and the app password.';
export const STALE = 'The folder changed since the search (its UIDVALIDITY changed). Search again.';
export const GONE = 'A message no longer exists (it was moved or deleted). Search again.';
export const SEND_OFF = 'Sending mail is switched off in settings.';
export const NO_TRASH = 'No Trash folder chosen in settings, so messages can\'t be deleted.';
export const COPY_FAILED = "Sent; the copy couldn't be saved in Sent.";

export type Security = 'tls' | 'starttls' | 'none';
export type EmailSettings = {
  imapHost: string;
  imapPort: number;
  imapSecurity: Security;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: Security;
  username: string;
  fromAddress: string;
  fromName: string;
};
export type FolderConfig = { id: string; read: boolean; organize: boolean };
export type EmailConfig = {
  folders: FolderConfig[];
  send: boolean;
  serverSavesSent: boolean;
  trashFolder: string | null;
  sentFolder: string | null;
};
type Ctx = ConnectionContext<EmailConfig, EmailSettings>;

/** Errors of ours, and server refusals of a command: returned to the agent, no status change. */
export class MailError extends Error {}

type Refusal = { refuse: string };
const isRefusal = (x: unknown): x is Refusal => Boolean(x && typeof x === 'object' && 'refuse' in x);

// ---------------------------------------------------------------------------
// Settings

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);
const HOST = /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/;
const EMAIL = /^[^\s@<>()",;:\\[\]]+@[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/;
export const isAddress = (a: string) => a.length <= 320 && EMAIL.test(a);

const port = z.coerce.number().int().min(1).max(65_535);
const host = z.string().trim().toLowerCase().regex(HOST, 'must be a host name, e.g. imap.example.com');
const settingsSchema = z.object({
  imapHost: host,
  imapPort: port,
  imapSecurity: z.enum(['tls', 'starttls', 'none']),
  smtpHost: host,
  smtpPort: port,
  smtpSecurity: z.enum(['tls', 'starttls', 'none']),
  username: z.string().trim().min(1).max(320),
  fromAddress: z.string().trim().max(320).optional(),
  fromName: z
    .string()
    .trim()
    .max(200)
    .regex(/^[^\r\n]*$/, 'must be one line')
    .optional(),
});

export function parseSettings(raw: unknown): EmailSettings {
  const r = settingsSchema.safeParse(raw);
  if (!r.success) {
    const i = r.error.issues[0]!;
    throw new Error(`Invalid setting ${i.path.join('.') || '(settings)'}: ${i.message}`);
  }
  const s = r.data;
  const fromAddress = s.fromAddress || (isAddress(s.username) ? s.username : '');
  if (!isAddress(fromAddress)) throw new Error('Invalid setting fromAddress: must be an email address.');
  for (const [h, sec, label] of [
    [s.imapHost, s.imapSecurity, 'IMAP'],
    [s.smtpHost, s.smtpSecurity, 'SMTP'],
  ] as const) {
    if (sec === 'none' && !LOCAL_HOSTS.has(h)) throw new Error(`The ${label} server must use TLS or STARTTLS; plain connections are only allowed to localhost.`);
  }
  return { ...s, fromAddress, fromName: s.fromName ?? '' };
}

const accountOf = (s: EmailSettings) => `${s.username} on ${s.imapHost}`;

// ---------------------------------------------------------------------------
// IMAP

const errCode = (err: unknown) => (err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined);
const reasonOf = (err: unknown): string => {
  const code = errCode(err);
  if (typeof code === 'string' && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/i.test(code)) return "its certificate isn't valid";
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'the name was not found';
  if (code === 'ECONNREFUSED') return 'the connection was refused';
  if (code === 'ETIMEDOUT' || code === 'ETIMEOUT' || code === 'CONNECT_TIMEOUT' || code === 'GREETING_TIMEOUT') return 'it timed out';
  const msg = err instanceof Error ? err.message : String(err);
  return msg.slice(0, 200);
};
const unreachable = (h: string, err: unknown) => new ConnectorError('unreachable', `The mail server ${h} can't be reached right now (${reasonOf(err)}).`);

/**
 * Whether a login failure is the password's fault. Strict (tool calls): only an explicit
 * `AUTHENTICATIONFAILED`, so a rate limit or "too many connections" never sets `reconnect`.
 * Loose (the user connecting in settings, where nothing is stored on failure): any refused LOGIN,
 * because many servers answer a wrong password with a plain `NO LOGIN failed`.
 */
const imapAuthFailed = (err: unknown, loose = false) => {
  const e = err as { authenticationFailed?: boolean; serverResponseCode?: string };
  return Boolean(e?.authenticationFailed) && (loose || e.serverResponseCode === 'AUTHENTICATIONFAILED');
};

function imapClient(s: EmailSettings, password: string): ImapFlow {
  return new ImapFlow({
    host: s.imapHost,
    port: s.imapPort,
    secure: s.imapSecurity === 'tls',
    doSTARTTLS: s.imapSecurity === 'starttls',
    auth: { user: s.username, pass: password.trim() },
    tls: { rejectUnauthorized: true },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: SOCKET_TIMEOUT_MS,
  });
}

/**
 * Opens an IMAP connection, runs `fn` and closes it. A login refusal is `auth`; a failure to
 * connect is `unreachable`; a command the server refuses is a MailError (no status change); a
 * connection lost mid-call is `unreachable`.
 */
async function withImap<T>(s: EmailSettings, password: string, signal: AbortSignal | undefined, fn: (c: ImapFlow) => Promise<T>, looseAuth = false): Promise<T> {
  const c = imapClient(s, password);
  c.on('error', () => {
    // Surfaces as a rejected command; without a listener it would crash the process.
  });
  const onAbort = () => c.close();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    try {
      await c.connect();
    } catch (err) {
      if (signal?.aborted) throw err;
      if (imapAuthFailed(err, looseAuth)) throw new ConnectorError('auth', LOGIN_REFUSED);
      throw unreachable(s.imapHost, err);
    }
    try {
      return await fn(c);
    } catch (err) {
      if (signal?.aborted || err instanceof MailError || err instanceof ConnectorError) throw err;
      const e = err as { responseStatus?: string; responseText?: string };
      if (e?.responseStatus === 'NO' || e?.responseStatus === 'BAD') throw new MailError(`The mail server refused: ${e.responseText || 'no reason given'}`);
      throw unreachable(s.imapHost, err);
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await c.logout().catch(() => c.close());
  }
}

const imap = <T>(ctx: Ctx, fn: (c: ImapFlow) => Promise<T>) => withImap(ctx.settings, ctx.credentials.password ?? '', ctx.signal, fn);

type Folder = { path: string; specialUse?: string };

async function listFolders(c: ImapFlow): Promise<Folder[]> {
  const list = await c.list();
  return list
    .filter((f) => !f.flags.has('\\Noselect') && !f.flags.has('\\NonExistent'))
    .map((f) => {
      const specialUse = f.path.toUpperCase() === 'INBOX' ? '\\Inbox' : f.specialUseSource === 'extension' ? f.specialUse : undefined;
      return { path: f.path, ...(specialUse ? { specialUse } : {}) };
    });
}

/** Opens a folder and checks its UIDVALIDITY against the ids'. Read-only unless organizing. */
async function open(c: ImapFlow, path: string, uidValidity: string | undefined, write: boolean): Promise<void> {
  const box = await c.mailboxOpen(path, { readOnly: !write });
  if (uidValidity !== undefined && String(box.uidValidity) !== uidValidity) throw new MailError(STALE);
}

// ---------------------------------------------------------------------------
// SMTP

function transport(s: EmailSettings, password: string) {
  return nodemailer.createTransport({
    host: s.smtpHost,
    port: s.smtpPort,
    secure: s.smtpSecurity === 'tls',
    requireTLS: s.smtpSecurity === 'starttls',
    ignoreTLS: s.smtpSecurity === 'none',
    auth: { user: s.username, pass: password.trim() },
    tls: { rejectUnauthorized: true },
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: SOCKET_TIMEOUT_MS,
    logger: false,
  });
}

const smtpCode = (err: unknown) => (err && typeof err === 'object' ? (err as { responseCode?: number }).responseCode : undefined);

/**
 * SMTP 535 is a login refusal; any other server answer or failure is `unreachable` while verifying.
 * `looseAuth` (the user connecting): any rejected AUTH (`EAUTH`, a 5xx to AUTH) is a refusal too.
 */
function smtpError(s: EmailSettings, err: unknown, sending: boolean, looseAuth = false): Error {
  const code = smtpCode(err);
  if (code === 535) return new ConnectorError('auth', LOGIN_REFUSED);
  if (looseAuth && errCode(err) === 'EAUTH' && typeof code === 'number' && code >= 500) return new ConnectorError('auth', LOGIN_REFUSED);
  if (sending && typeof code === 'number' && code >= 400) {
    const text = (err as { response?: string }).response ?? (err instanceof Error ? err.message : '');
    return new MailError(`The mail server refused the message: ${text.slice(0, 300)}`);
  }
  return new ConnectorError('unreachable', `The mail server ${s.smtpHost} can't be reached right now (${reasonOf(err)}).`);
}

// ---------------------------------------------------------------------------
// Config

const configSchema = z.object({
  folders: z.array(z.object({ id: z.string().min(1).max(1_000), read: z.boolean(), organize: z.boolean() })).max(1_000),
  send: z.boolean().optional(),
  serverSavesSent: z.boolean().optional(),
  trashFolder: z.string().max(1_000).nullable().optional(),
  sentFolder: z.string().max(1_000).nullable().optional(),
});

const TRASH_NAMES = ['trash', 'deleted items', 'deleted messages', 'bin'];
const SENT_NAMES = ['sent', 'sent items', 'sent messages'];
const lastSegment = (path: string) => (path.split(/[/.]/).at(-1) ?? path).toLowerCase();

/** The special-use folder, else the first folder with a common name. */
export function guessFolder(resources: Resource[], use: '\\Trash' | '\\Sent'): string | null {
  const flagged = resources.find((r) => r.specialUse === use);
  if (flagged) return flagged.id;
  const names = use === '\\Trash' ? TRASH_NAMES : SENT_NAMES;
  for (const n of names) {
    const hit = resources.find((r) => lastSegment(r.id) === n || r.id.toLowerCase() === n);
    if (hit) return hit.id;
  }
  return null;
}

function parseConfig(raw: unknown, resources: Resource[]): EmailConfig {
  const r = configSchema.safeParse(raw);
  if (!r.success) throw new Error('config must be { folders: [{ id, read, organize }], send, serverSavesSent, trashFolder, sentFolder }.');
  const ids = new Set(resources.map((x) => x.id));
  const folders: FolderConfig[] = [];
  for (const f of r.data.folders) {
    if (!ids.has(f.id)) throw new Error(`Unknown folder ${f.id}.`);
    if (!f.read && !f.organize) continue;
    if (folders.some((x) => x.id === f.id)) throw new Error(`The folder "${f.id}" is listed twice.`);
    folders.push({ id: f.id, read: true, organize: f.organize });
  }
  const special = (v: string | null | undefined, use: '\\Trash' | '\\Sent'): string | null => {
    if (v === undefined) return guessFolder(resources, use);
    if (v !== null && !ids.has(v)) throw new Error(`Unknown folder ${v}.`);
    return v;
  };
  return {
    folders,
    send: r.data.send ?? false,
    serverSavesSent: r.data.serverSavesSent ?? false,
    trashFolder: special(r.data.trashFolder, '\\Trash'),
    sentFolder: special(r.data.sentFolder, '\\Sent'),
  };
}

/** A new connection: INBOX read, sending off, Trash and Sent guessed. A reconnect (same account) keeps what still exists. */
function initialConfig(resources: Resource[], previous?: unknown): EmailConfig {
  const ids = new Set(resources.map((x) => x.id));
  const prev = configSchema.safeParse(previous);
  if (!prev.success) {
    const inbox = resources.find((x) => x.id.toUpperCase() === 'INBOX');
    return {
      folders: inbox ? [{ id: inbox.id, read: true, organize: false }] : [],
      send: false,
      serverSavesSent: false,
      trashFolder: guessFolder(resources, '\\Trash'),
      sentFolder: guessFolder(resources, '\\Sent'),
    };
  }
  const keep = (v: string | null | undefined, use: '\\Trash' | '\\Sent') => (v === null ? null : v !== undefined && ids.has(v) ? v : guessFolder(resources, use));
  return {
    folders: prev.data.folders.filter((f) => ids.has(f.id) && (f.read || f.organize)).map((f) => ({ id: f.id, read: true, organize: f.organize })),
    send: prev.data.send ?? false,
    serverSavesSent: prev.data.serverSavesSent ?? false,
    trashFolder: keep(prev.data.trashFolder, '\\Trash'),
    sentFolder: keep(prev.data.sentFolder, '\\Sent'),
  };
}

const readable = (ctx: Ctx, path: string) => ctx.config.folders.some((f) => f.id === path && f.read);
/**
 * The ticked folder a folder name the model typed means: an exact match, or INBOX in any case,
 * since IMAP treats INBOX as case-insensitive (RFC 3501 §5.1) and models write "Inbox".
 */
const readableFolder = (ctx: Ctx, path: string) =>
  ctx.config.folders.find((f) => f.read && (f.id === path || (f.id.toUpperCase() === 'INBOX' && path.toUpperCase() === 'INBOX')))?.id;
const organizable = (ctx: Ctx, path: string) => ctx.config.folders.some((f) => f.id === path && f.organize);

// ---------------------------------------------------------------------------
// Message ids: `<folder path>:<UIDVALIDITY>:<UID>`

type MessageRef = { folder: string; uidValidity: string; uid: number };
export const messageId = (folder: string, uidValidity: unknown, uid: number) => `${folder}:${String(uidValidity)}:${uid}`;

function parseRef(id: string): MessageRef | undefined {
  const m = /^(.+):(\d+):(\d+)$/s.exec(id);
  if (!m) return undefined;
  return { folder: m[1]!, uidValidity: m[2]!, uid: Number(m[3]) };
}

type Group = { folder: string; uidValidity: string; uids: number[] };

/** Parses ids, grouped by folder; refuses bad ids, too many, or a folder `allowed` refuses. */
function groupRefs(ids: string[], allowed: (folder: string) => boolean, what: string): Group[] | Refusal {
  if (!ids.length) return { refuse: 'Give at least one message id.' };
  if (ids.length > MAX_IDS) return { refuse: `At most ${MAX_IDS} messages at a time.` };
  const groups = new Map<string, Group>();
  for (const id of ids) {
    const ref = parseRef(id);
    if (!ref) return { refuse: `Invalid message id ${JSON.stringify(id).slice(0, 100)}. Use ids from email_search.` };
    if (!allowed(ref.folder)) return { refuse: `The folder "${ref.folder}" isn't one you may ${what}.` };
    const g = groups.get(ref.folder);
    if (g && g.uidValidity !== ref.uidValidity) return { refuse: STALE };
    if (g) {
      if (!g.uids.includes(ref.uid)) g.uids.push(ref.uid);
    } else groups.set(ref.folder, { folder: ref.folder, uidValidity: ref.uidValidity, uids: [ref.uid] });
  }
  return [...groups.values()];
}

// ---------------------------------------------------------------------------
// Text and addresses

const dayFormat = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone });
const hourFormat = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone });
const whenText = (d?: Date | null) => (d && !Number.isNaN(d.getTime()) ? `${dayFormat.format(d).replace(',', '')} ${hourFormat.format(d)}` : '(no date)');
const toDate = (v: unknown): Date | undefined => {
  const d = v instanceof Date ? v : typeof v === 'string' ? new Date(v) : undefined;
  return d && !Number.isNaN(d.getTime()) ? d : undefined;
};
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

type Addr = { name: string; address: string };
const envAddrs = (list?: { name?: string; address?: string }[]): Addr[] =>
  (list ?? []).filter((a) => a.address).map((a) => ({ name: a.name ?? '', address: a.address! }));
const addrText = (a: Addr) => (a.name ? `${a.name} <${a.address}>` : a.address);
const addrsText = (l: Addr[]) => l.map(addrText).join(', ');
/** Addresses only: the card never shows a display name someone else chose. */
const bare = (l: Addr[]) => l.map((a) => a.address).join(', ');

function parsedAddrs(v: AddressObject | AddressObject[] | undefined): Addr[] {
  const out: Addr[] = [];
  const walk = (list: { address?: string; name?: string; group?: unknown[] }[]) => {
    for (const a of list) {
      if (a.group) walk(a.group as typeof list);
      else if (a.address) out.push({ name: a.name ?? '', address: a.address });
    }
  };
  for (const o of v ? [v].flat() : []) walk(o.value);
  return out;
}

/** One address from the model: a bare address or `Name <address>`; groups and lists are refused. */
function parseRecipient(text: string): Addr | undefined {
  if (/[\r\n]/.test(text)) return undefined;
  const list = addressparser(text);
  if (list.length !== 1) return undefined;
  const a = list[0]!;
  if (a.group || !a.address || !isAddress(a.address)) return undefined;
  return { name: a.name ?? '', address: a.address };
}

function recipients(list: string[] | undefined, label: string): Addr[] | Refusal {
  const out: Addr[] = [];
  for (const t of list ?? []) {
    const a = parseRecipient(t);
    if (!a) return { refuse: `Invalid address in ${label}: ${JSON.stringify(t).slice(0, 100)}. Give plain addresses, one per entry.` };
    out.push(a);
  }
  return out;
}

const lower = (s: string) => s.toLowerCase();
const ownAddresses = (s: EmailSettings) => new Set([s.fromAddress, s.username].filter(isAddress).map(lower));

// ---------------------------------------------------------------------------
// Composing

type Draft = { to: Addr[]; cc: Addr[]; bcc: Addr[]; subject: string; text: string; inReplyTo?: string; references?: string[] };
type Composed = {
  /** The bytes SMTP gets: no Bcc header. */
  raw: Buffer;
  /** The Sent copy: the same message, with Bcc kept. */
  copy: Buffer;
  envelope: { from: string; to: string[] };
  messageId: string;
  date: Date;
  parsed: ParsedMail;
};

async function compose(s: EmailSettings, d: Draft): Promise<Composed> {
  const domain = s.fromAddress.split('@')[1] ?? 'localhost';
  const msgId = `<${randomUUID()}@${domain}>`;
  const date = new Date();
  const build = (keepBcc: boolean) => {
    const node = new MailComposer({
      from: s.fromName ? { name: s.fromName, address: s.fromAddress } : s.fromAddress,
      to: d.to,
      cc: d.cc.length ? d.cc : undefined,
      bcc: d.bcc.length ? d.bcc : undefined,
      subject: d.subject,
      text: d.text,
      messageId: msgId,
      date,
      inReplyTo: d.inReplyTo,
      references: d.references?.length ? d.references : undefined,
      disableFileAccess: true,
      disableUrlAccess: true,
    }).compile();
    node.keepBcc = keepBcc;
    return node.build();
  };
  const [raw, copy] = await Promise.all([build(false), build(true)]);
  const parsed = await simpleParser(copy);
  const to = [...d.to, ...d.cc, ...d.bcc].map((a) => a.address);
  return { raw, copy, envelope: { from: s.fromAddress, to }, messageId: msgId, date, parsed };
}

/** The card's details: the headers and the full body, from the composed message parsed back. */
function messageDetails(c: Composed): Record<string, string> {
  const p = c.parsed;
  const details: Record<string, string> = { From: addrsText(parsedAddrs(p.from)), To: bare(parsedAddrs(p.to)) };
  const cc = parsedAddrs(p.cc);
  const bcc = parsedAddrs(p.bcc);
  if (cc.length) details.Cc = bare(cc);
  if (bcc.length) details.Bcc = bare(bcc);
  details.Subject = p.subject ?? '';
  details.Text = (p.text ?? '').replace(/\n$/, '');
  return details;
}

const recipientSummary = (c: Composed) => {
  const all = [...parsedAddrs(c.parsed.to), ...parsedAddrs(c.parsed.cc), ...parsedAddrs(c.parsed.bcc)].map((a) => a.address);
  return all.length > 4 ? `${all.slice(0, 3).join(', ')} and ${all.length - 3} more` : all.join(', ');
};

// ---------------------------------------------------------------------------
// Plans: every check, shared by describeCall and execute

const sendInput = z.object({
  to: z.array(z.string()).min(1).describe('Recipient addresses'),
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional(),
  subject: z.string().max(500),
  text: z.string().describe('The plain-text body'),
});
const replyInput = z.object({
  id: z.string().describe('The message id from email_search or email_read'),
  text: z.string().describe('The plain-text body of the reply (the original is not quoted)'),
  replyAll: z.boolean().optional().describe('Also reply to the other recipients'),
});
const idsInput = z.array(z.string()).min(1).max(MAX_IDS);
const markInput = z.object({
  ids: idsInput.describe(`Message ids (at most ${MAX_IDS})`),
  read: z.boolean().optional().describe('Mark as read (true) or unread (false)'),
  flagged: z.boolean().optional().describe('Flag (true) or unflag (false)'),
});
const moveInput = z.object({ ids: idsInput.describe(`Message ids (at most ${MAX_IDS})`), to: z.string().describe('The destination folder') });
const deleteInput = z.object({ ids: idsInput.describe(`Message ids (at most ${MAX_IDS})`) });

const invalid = (err: z.ZodError): Refusal => ({ refuse: `Invalid input: ${z.prettifyError(err)}` });

function checkDraftText(subject: string, text: string): Refusal | undefined {
  if (/[\r\n]/.test(subject)) return { refuse: 'The subject must be one line.' };
  if (text.length > MAX_SEND_TEXT) return { refuse: `The text is at most ${MAX_SEND_TEXT.toLocaleString('en-US')} characters.` };
  return undefined;
}

type SendPlan = { composed: Composed; card: { summary: string; details: Record<string, string> } };

async function planSend(ctx: Ctx, raw: unknown): Promise<SendPlan | Refusal> {
  if (!ctx.config.send) return { refuse: SEND_OFF };
  const r = sendInput.safeParse(raw);
  if (!r.success) return invalid(r.error);
  const to = recipients(r.data.to, 'to');
  const cc = recipients(r.data.cc, 'cc');
  const bcc = recipients(r.data.bcc, 'bcc');
  for (const x of [to, cc, bcc]) if (isRefusal(x)) return x;
  const all = [to, cc, bcc] as Addr[][];
  if (all.flat().length > MAX_RECIPIENTS) return { refuse: `At most ${MAX_RECIPIENTS} recipients.` };
  const bad = checkDraftText(r.data.subject, r.data.text);
  if (bad) return bad;
  const composed = await compose(ctx.settings, { to: all[0]!, cc: all[1]!, bcc: all[2]!, subject: r.data.subject, text: r.data.text });
  const subject = composed.parsed.subject ?? '';
  return { composed, card: { summary: `Send "${clip(subject, 80)}" to ${recipientSummary(composed)}`, details: messageDetails(composed) } };
}

type Original = { from: Addr[]; replyTo: Addr[]; to: Addr[]; cc: Addr[]; subject: string; date?: Date; messageId?: string; references: string[] };

/** Fetches a message's headers (read-only), checking the folder may be read. */
async function loadOriginal(ctx: Ctx, id: string): Promise<Original | Refusal> {
  const ref = parseRef(id);
  if (!ref) return { refuse: 'Invalid message id. Use an id from email_search.' };
  if (!readable(ctx, ref.folder)) return { refuse: `The folder "${ref.folder}" isn't one you may read.` };
  return imap(ctx, async (c) => {
    try {
      await open(c, ref.folder, ref.uidValidity, false);
    } catch (err) {
      if (err instanceof MailError && err.message === STALE) return { refuse: STALE };
      throw err;
    }
    const msg = await c.fetchOne(String(ref.uid), { uid: true, headers: true }, { uid: true });
    if (!msg || !msg.headers) return { refuse: GONE };
    const p = await simpleParser(msg.headers);
    const refs = [p.references ?? []].flat().filter(Boolean);
    return {
      from: parsedAddrs(p.from),
      replyTo: parsedAddrs(p.replyTo),
      to: parsedAddrs(p.to),
      cc: parsedAddrs(p.cc),
      subject: p.subject ?? '',
      date: p.date,
      messageId: p.messageId,
      references: refs,
    };
  });
}

/** Who a reply goes to: Reply-To or From; with replyAll also To and Cc, without your own addresses. */
export function replyRecipients(o: Pick<Original, 'from' | 'replyTo' | 'to' | 'cc'>, own: Set<string>, replyAll: boolean): { to: Addr[]; cc: Addr[] } {
  const seen = new Set<string>();
  const uniq = (l: Addr[]) => l.filter((a) => (seen.has(lower(a.address)) ? false : (seen.add(lower(a.address)), true)));
  const to = uniq(o.replyTo.length ? o.replyTo : o.from);
  if (!replyAll) return { to, cc: [] };
  const extras = (l: Addr[]) => uniq(l.filter((a) => !own.has(lower(a.address))));
  return { to: [...to, ...extras(o.to)], cc: extras(o.cc) };
}

type ReplyPlan = SendPlan;

async function planReply(ctx: Ctx, raw: unknown): Promise<ReplyPlan | Refusal> {
  if (!ctx.config.send) return { refuse: SEND_OFF };
  const r = replyInput.safeParse(raw);
  if (!r.success) return invalid(r.error);
  const bad = checkDraftText('', r.data.text);
  if (bad) return bad;
  const o = await loadOriginal(ctx, r.data.id);
  if (isRefusal(o)) return o;
  const { to, cc } = replyRecipients(o, ownAddresses(ctx.settings), r.data.replyAll ?? false);
  if (!to.length) return { refuse: 'The message has no sender address to reply to.' };
  if (to.length + cc.length > MAX_RECIPIENTS) return { refuse: `At most ${MAX_RECIPIENTS} recipients.` };
  const invalidAddr = [...to, ...cc].find((a) => !isAddress(a.address));
  if (invalidAddr) return { refuse: `The message has an invalid address: ${JSON.stringify(invalidAddr.address).slice(0, 100)}.` };
  const subject = /^re:/i.test(o.subject.trim()) ? o.subject.trim() : `Re: ${o.subject.trim()}`;
  const references = o.messageId ? [...o.references, o.messageId] : o.references;
  const composed = await compose(ctx.settings, { to, cc, bcc: [], subject, text: r.data.text, inReplyTo: o.messageId, references });
  const details = messageDetails(composed);
  const sender = o.from.length ? bare(o.from) : '(no sender)';
  const withReplyTo: Record<string, string> = {};
  for (const [k, v] of Object.entries(details)) {
    if (k === 'Subject') {
      withReplyTo['In reply to'] = `${sender}: "${clip(o.subject, 120)}" (${whenText(o.date)})`;
      if (o.replyTo.length && bare(o.replyTo).toLowerCase() !== bare(o.from).toLowerCase()) withReplyTo['Reply-To'] = bare(o.replyTo);
    }
    withReplyTo[k] = v;
  }
  return { composed, card: { summary: `Reply to ${recipientSummary(composed)} "${clip(composed.parsed.subject ?? subject, 80)}"`, details: withReplyTo } };
}

type Listed = { id: string; folder: string; from: string; subject: string; date: string };

/** Looks up messages (read-only) for an organize card: sender address, subject and date of each. */
async function lookup(c: ImapFlow, groups: Group[]): Promise<Listed[] | Refusal> {
  const out: Listed[] = [];
  for (const g of groups) {
    try {
      await open(c, g.folder, g.uidValidity, false);
    } catch (err) {
      if (err instanceof MailError && err.message === STALE) return { refuse: STALE };
      throw err;
    }
    const found = await c.fetchAll(g.uids.join(','), { uid: true, envelope: true, internalDate: true }, { uid: true });
    if (found.length !== g.uids.length || !g.uids.every((u) => found.some((m) => m.uid === u))) return { refuse: GONE };
    for (const m of found) {
      const date = toDate(m.envelope?.date) ?? toDate(m.internalDate);
      out.push({
        id: messageId(g.folder, g.uidValidity, m.uid),
        folder: g.folder,
        from: bare(envAddrs(m.envelope?.from)) || '(no sender)',
        subject: m.envelope?.subject ?? '',
        date: whenText(date),
      });
    }
  }
  return out;
}

const messagesWord = (n: number) => (n === 1 ? '1 message' : `${n} messages`);
const foldersText = (groups: Group[]) => groups.map((g) => g.folder).join(', ');

function listDetails(listed: Listed[]): Record<string, string> {
  const d: Record<string, string> = {};
  listed.forEach((m, i) => {
    d[`Message ${i + 1}`] = `${m.from}: "${clip(m.subject || '(no subject)', 100)}" (${m.date}${m.folder ? `, ${m.folder}` : ''})`;
  });
  return d;
}

type OrganizePlan = { groups: Group[]; count: number; card: { summary: string; details: Record<string, string> } };

async function planMove(ctx: Ctx, raw: unknown): Promise<(OrganizePlan & { to: string }) | Refusal> {
  const r = moveInput.safeParse(raw);
  if (!r.success) return invalid(r.error);
  const groups = groupRefs(r.data.ids, (f) => organizable(ctx, f), 'organize');
  if (isRefusal(groups)) return groups;
  const to = r.data.to;
  if (!organizable(ctx, to)) return { refuse: `The folder "${to}" isn't one you may move messages into (it needs Organize in settings).` };
  if (groups.some((g) => g.folder === to)) return { refuse: `The messages are already in "${to}".` };
  return imap(ctx, async (c) => {
    if (!(await listFolders(c)).some((f) => f.path === to)) return { refuse: `The folder "${to}" no longer exists.` };
    const listed = await lookup(c, groups);
    if (isRefusal(listed)) return listed;
    const summary = `Move ${messagesWord(listed.length)} from ${foldersText(groups)} to ${to}`;
    return { groups, count: listed.length, to, card: { summary, details: { To: to, ...listDetails(listed) } } };
  });
}

async function planDelete(ctx: Ctx, raw: unknown): Promise<(OrganizePlan & { trash: string }) | Refusal> {
  const r = deleteInput.safeParse(raw);
  if (!r.success) return invalid(r.error);
  const trash = ctx.config.trashFolder;
  if (!trash) return { refuse: NO_TRASH };
  const groups = groupRefs(r.data.ids, (f) => organizable(ctx, f), 'organize');
  if (isRefusal(groups)) return groups;
  if (groups.some((g) => g.folder === trash)) return { refuse: 'The messages are already in Trash; deleting them permanently isn\'t supported.' };
  return imap(ctx, async (c) => {
    if (!(await listFolders(c)).some((f) => f.path === trash)) return { refuse: `The Trash folder "${trash}" no longer exists. Choose another in settings.` };
    const listed = await lookup(c, groups);
    if (isRefusal(listed)) return listed;
    const summary = `Delete ${messagesWord(listed.length)} from ${foldersText(groups)} (to ${trash === 'Trash' ? 'Trash' : `Trash: ${trash}`})`;
    return { groups, count: listed.length, trash, card: { summary, details: { 'Moved to': trash, ...listDetails(listed) } } };
  });
}

async function planMark(ctx: Ctx, raw: unknown): Promise<OrganizePlan | Refusal> {
  const r = markInput.safeParse(raw);
  if (!r.success) return invalid(r.error);
  if (r.data.read === undefined && r.data.flagged === undefined) return { refuse: 'Give read, flagged or both.' };
  const groups = groupRefs(r.data.ids, (f) => organizable(ctx, f), 'organize');
  if (isRefusal(groups)) return groups;
  return imap(ctx, async (c) => {
    const listed = await lookup(c, groups);
    if (isRefusal(listed)) return listed;
    const what = [r.data.read === undefined ? '' : r.data.read ? 'read' : 'unread', r.data.flagged === undefined ? '' : r.data.flagged ? 'flagged' : 'unflagged']
      .filter(Boolean)
      .join(' and ');
    return { groups, count: listed.length, card: { summary: `Mark ${messagesWord(listed.length)} as ${what}`, details: listDetails(listed) } };
  });
}

/** Moves UIDs: MOVE, or COPY + \Deleted + UID EXPUNGE of just those UIDs; never a plain EXPUNGE. */
async function moveUids(c: ImapFlow, g: Group, to: string): Promise<void> {
  await open(c, g.folder, g.uidValidity, true);
  if (!c.capabilities.has('MOVE') && !c.capabilities.has('UIDPLUS')) {
    throw new MailError('This mail server supports neither MOVE nor UIDPLUS, so messages can\'t be moved safely.');
  }
  const r = await c.messageMove(g.uids.join(','), to, { uid: true });
  if (!r) throw new MailError(`The mail server couldn't move the messages to "${to}".`);
}

// ---------------------------------------------------------------------------
// Search and read

type SearchHit = {
  id: string;
  folder: string;
  from: string;
  to: string;
  date: string;
  subject: string;
  unread: boolean;
  flagged: boolean;
  snippet: string;
  attachments: { name: string; size: number; type: string }[];
};

/** A local date (YYYY-MM-DD or a timestamp) as the UTC midnight imapflow formats as an IMAP date. */
function imapDate(text: string): Date | undefined {
  const t = text.trim();
  const d = /^\d{4}-\d{2}-\d{2}$/.test(t) ? t : (() => {
    const ts = parseTimestamp(t);
    return ts ? localDateOf(ts) : undefined;
  })();
  if (!d) return undefined;
  const date = new Date(`${d}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function walk(node: MessageStructureObject | undefined, visit: (n: MessageStructureObject) => void) {
  if (!node) return;
  visit(node);
  for (const child of node.childNodes ?? []) walk(child, visit);
}

const isAttachment = (n: MessageStructureObject) =>
  !n.childNodes?.length &&
  !n.type.startsWith('multipart/') &&
  (n.disposition === 'attachment' || Boolean(n.dispositionParameters?.filename) || (Boolean(n.parameters?.name) && !n.type.startsWith('text/')));

function attachmentsOf(structure?: MessageStructureObject) {
  const out: { name: string; size: number; type: string }[] = [];
  walk(structure, (n) => {
    if (!isAttachment(n)) return;
    const size = n.size ?? 0;
    out.push({
      name: n.dispositionParameters?.filename ?? n.parameters?.name ?? '(unnamed)',
      size: n.encoding?.toLowerCase() === 'base64' ? Math.round((size * 3) / 4) : size,
      type: n.type,
    });
  });
  return out;
}

/** The first text/plain part, else text/html (not attachments). */
function textPart(structure?: MessageStructureObject): MessageStructureObject | undefined {
  let plain: MessageStructureObject | undefined;
  let html: MessageStructureObject | undefined;
  walk(structure, (n) => {
    if (isAttachment(n)) return;
    if (!plain && n.type === 'text/plain') plain = n;
    if (!html && n.type === 'text/html') html = n;
  });
  return plain ?? html;
}

/** Decodes one fetched body part (transfer encoding, charset, HTML to text) by parsing it as a tiny message. */
async function partText(node: MessageStructureObject, raw: Buffer): Promise<string> {
  const charset = node.parameters?.charset ? `; charset="${node.parameters.charset.replace(/"/g, '')}"` : '';
  const head = `Content-Type: ${node.type}${charset}\r\nContent-Transfer-Encoding: ${node.encoding ?? '7bit'}\r\n\r\n`;
  const p = await simpleParser(Buffer.concat([Buffer.from(head), raw]));
  return p.text ?? '';
}

const addrsOfEnvelope = (l?: { name?: string; address?: string }[]) => addrsText(envAddrs(l));

async function searchFolder(c: ImapFlow, folder: string, query: Record<string, unknown>, limit: number): Promise<{ total: number; hits: (SearchHit & { sort: number })[] }> {
  const box = await c.mailboxOpen(folder, { readOnly: true });
  const uids = (await c.search(query, { uid: true })) || [];
  if (!uids.length) return { total: 0, hits: [] };
  const top = [...uids].sort((a, b) => b - a).slice(0, limit);
  const msgs: FetchMessageObject[] = await c.fetchAll(top.join(','), { uid: true, envelope: true, flags: true, internalDate: true, bodyStructure: true }, { uid: true });
  const hits: (SearchHit & { sort: number })[] = [];
  for (const m of msgs) {
    const part = textPart(m.bodyStructure);
    let snippet = '';
    if (part && (part.size ?? 0) <= MAX_SNIPPET_PART) {
      const key = part.part ?? '1';
      const got = await c.fetchOne(String(m.uid), { uid: true, bodyParts: [key] }, { uid: true });
      const raw = got && got.bodyParts?.get(key);
      // Cleaned before clipping: preheader padding would otherwise use up the whole snippet.
      if (raw) snippet = clip(oneLine(cleanText(await partText(part, raw))), SNIPPET);
    }
    const date = toDate(m.envelope?.date) ?? toDate(m.internalDate);
    hits.push({
      id: messageId(folder, box.uidValidity, m.uid),
      folder,
      from: addrsOfEnvelope(m.envelope?.from),
      to: addrsOfEnvelope(m.envelope?.to),
      date: date ? isoInZone(date) : '',
      subject: m.envelope?.subject ?? '',
      unread: !m.flags?.has('\\Seen'),
      flagged: Boolean(m.flags?.has('\\Flagged')),
      snippet,
      attachments: attachmentsOf(m.bodyStructure),
      sort: date?.getTime() ?? 0,
    });
  }
  return { total: uids.length, hits };
}

const searchInput = z.object({
  folder: z.string().optional().describe('Only this folder (default: every folder you may read)'),
  from: z.string().optional(),
  to: z.string().optional(),
  subject: z.string().optional(),
  text: z.string().optional().describe('Text anywhere in the headers or body'),
  since: z.string().optional().describe(`Received on or after this date (YYYY-MM-DD, in ${timeZone})`),
  before: z.string().optional().describe('Received before this date (YYYY-MM-DD)'),
  unread: z.boolean().optional(),
  flagged: z.boolean().optional(),
  limit: z.number().int().min(1).max(MAX_RESULTS).optional().describe(`At most this many, newest first (default ${DEFAULT_RESULTS}, max ${MAX_RESULTS})`),
});

// ---------------------------------------------------------------------------
// Tools

async function sendComposed(ctx: Ctx, composed: Composed): Promise<{ notice?: string }> {
  let rejected: string[] = [];
  try {
    const info = await transport(ctx.settings, ctx.credentials.password ?? '').sendMail({ envelope: composed.envelope, raw: composed.raw });
    // The server may accept some recipients and refuse others; the send then still succeeds.
    rejected = ((info as { rejected?: unknown[] }).rejected ?? []).map((a) =>
      typeof a === 'string' ? a : String((a as { address?: unknown })?.address ?? a),
    );
  } catch (err) {
    throw smtpError(ctx.settings, err, true);
  }
  const notices = rejected.length ? [`The mail server refused these recipients, so they didn't get it: ${rejected.join(', ')}.`] : [];
  const result = () => (notices.length ? { notice: notices.join(' ') } : {});
  // Once SMTP accepted the mail it's sent: a failing Sent copy never turns that into an error.
  const sent = ctx.config.sentFolder;
  if (ctx.config.serverSavesSent || !sent) return result();
  try {
    await imap(ctx, async (c) => {
      const r = await c.append(sent, composed.copy, ['\\Seen'], composed.date);
      if (!r) throw new MailError('append failed');
    });
  } catch {
    notices.push(COPY_FAILED);
  }
  return result();
}

/** Moves each group in turn; a failure after some groups moved says what already moved. */
async function moveGroups(c: ImapFlow, groups: Group[], to: string): Promise<void> {
  let moved = 0;
  for (const g of groups) {
    try {
      await moveUids(c, g, to);
    } catch (err) {
      if (moved && err instanceof MailError) {
        throw new MailError(`${err.message} ${messagesWord(moved)} had already been moved to "${to}"; the rest were not.`);
      }
      throw err;
    }
    moved += g.uids.length;
  }
}

function tools(ctx: Ctx): ToolSet {
  return {
    email_folders: tool({
      description: 'Lists the mail folders you may use, with unread counts, and whether you may organize them and send mail.',
      inputSchema: z.object({}),
      execute: async () =>
        imap(ctx, async (c) => {
          const all = await listFolders(c);
          const folders = [];
          for (const f of ctx.config.folders) {
            const found = all.find((x) => x.path === f.id);
            if (!found) continue;
            const st = await c.status(f.id, { messages: true, unseen: true });
            folders.push({
              folder: f.id,
              ...(found.specialUse ? { specialUse: found.specialUse } : {}),
              organize: f.organize,
              messages: st ? (st.messages ?? null) : null,
              unread: st ? (st.unseen ?? null) : null,
            });
          }
          return { folders, maySend: ctx.config.send, trash: ctx.config.trashFolder, timeZone };
        }),
    }),

    email_search: tool({
      description:
        'Searches mail in the folders you may read, newest first. Returns ids (for email_read, email_reply and organizing), ' +
        'senders, subjects, dates, a snippet and attachment names. Searching never marks mail as read.',
      inputSchema: searchInput,
      execute: async (input) => {
        let folders = ctx.config.folders.filter((f) => f.read).map((f) => f.id);
        if (input.folder !== undefined) {
          const folder = readableFolder(ctx, input.folder);
          if (!folder) return alfredOnly({ error: `The folder "${input.folder}" isn't one you may read. Use email_folders.` });
          folders = [folder];
        }
        const query: Record<string, unknown> = {};
        for (const k of ['from', 'to', 'subject', 'text'] as const) if (input[k]?.trim()) query[k] = input[k]!.trim();
        if (input.since) {
          const d = imapDate(input.since);
          if (!d) return alfredOnly({ error: 'since must be a date, YYYY-MM-DD.' });
          query.since = d;
        }
        if (input.before) {
          const d = imapDate(input.before);
          if (!d) return alfredOnly({ error: 'before must be a date, YYYY-MM-DD.' });
          query.before = d;
        }
        if (input.unread !== undefined) query.seen = !input.unread;
        if (input.flagged !== undefined) query.flagged = input.flagged;
        if (!Object.keys(query).length) query.all = true;
        const limit = input.limit ?? DEFAULT_RESULTS;
        return imap(ctx, async (c) => {
          const existing = new Set((await listFolders(c)).map((f) => f.path));
          let total = 0;
          const hits: (SearchHit & { sort: number })[] = [];
          for (const f of folders) {
            if (!existing.has(f)) continue;
            const r = await searchFolder(c, f, query, limit);
            total += r.total;
            hits.push(...r.hits);
          }
          hits.sort((a, b) => b.sort - a.sort);
          const messages = hits.slice(0, limit).map(({ sort: _s, ...h }) => h);
          return {
            timeZone,
            messages,
            ...(total > messages.length ? { notice: `${messages.length} of ${total} shown; narrow the search to see others.` } : {}),
          };
        });
      },
    }),

    email_read: tool({
      description: 'Reads one message: headers, its plain text (HTML mail converted to text) and attachment names and sizes. Reading never marks it as read.',
      inputSchema: z.object({ id: z.string().describe('A message id from email_search') }),
      execute: async ({ id }) => {
        const ref = parseRef(id);
        if (!ref) return alfredOnly({ error: 'Invalid message id. Use an id from email_search.' });
        if (!readable(ctx, ref.folder)) return alfredOnly({ error: `The folder "${ref.folder}" isn't one you may read.` });
        return imap(ctx, async (c) => {
          await open(c, ref.folder, ref.uidValidity, false);
          const head = await c.fetchOne(String(ref.uid), { uid: true, flags: true, size: true }, { uid: true });
          if (!head) return alfredOnly({ error: GONE });
          if ((head.size ?? 0) > MAX_READ_BYTES) return alfredOnly({ error: 'The message is too large to read here.' });
          const msg = await c.fetchOne(String(ref.uid), { uid: true, source: true }, { uid: true });
          if (!msg || !msg.source) return alfredOnly({ error: GONE });
          const p = await simpleParser(msg.source, { skipImageLinks: true });
          let text = (p.text ?? '').trim();
          const cut = text.length > MAX_TEXT;
          if (cut) text = text.slice(0, MAX_TEXT);
          const replyTo = parsedAddrs(p.replyTo);
          return {
            id,
            folder: ref.folder,
            from: addrsText(parsedAddrs(p.from)),
            to: addrsText(parsedAddrs(p.to)),
            ...(parsedAddrs(p.cc).length ? { cc: addrsText(parsedAddrs(p.cc)) } : {}),
            ...(replyTo.length ? { replyTo: addrsText(replyTo) } : {}),
            date: p.date ? isoInZone(p.date) : '',
            subject: p.subject ?? '',
            unread: !head.flags?.has('\\Seen'),
            flagged: Boolean(head.flags?.has('\\Flagged')),
            text,
            attachments: p.attachments.map((a) => ({ name: a.filename ?? '(unnamed)', size: a.size, type: a.contentType })),
            ...(cut ? { notice: `The text is cut at ${MAX_TEXT.toLocaleString('en-US')} characters.` } : {}),
          };
        });
      },
    }),

    email_send: tool({
      description:
        'Sends a new plain-text mail from the connected address. Needs the user\'s approval, which shows the exact message. No attachments or HTML.',
      inputSchema: sendInput,
      execute: async (input) => {
        const plan = await planSend(ctx, input);
        if (isRefusal(plan)) return { error: plan.refuse };
        const r = await sendComposed(ctx, plan.composed);
        return { sent: { subject: plan.composed.parsed.subject ?? '', to: recipientSummary(plan.composed) }, ...r };
      },
    }),

    email_reply: tool({
      description:
        'Replies to a message in plain text. Recipients, subject and threading are computed from the original (its Reply-To, or ' +
        'its sender; with replyAll everyone else too). The original is not quoted. Needs the user\'s approval.',
      inputSchema: replyInput,
      execute: async (input) => {
        const plan = await planReply(ctx, input);
        if (isRefusal(plan)) return { error: plan.refuse };
        const r = await sendComposed(ctx, plan.composed);
        return { sent: { subject: plan.composed.parsed.subject ?? '', to: recipientSummary(plan.composed) }, ...r };
      },
    }),

    email_mark: tool({
      description: `Marks messages read or unread, and flags or unflags them (at most ${MAX_IDS}, in folders you may organize).`,
      inputSchema: markInput,
      execute: async (input) => {
        const plan = await planMark(ctx, input);
        if (isRefusal(plan)) return { error: plan.refuse };
        await imap(ctx, async (c) => {
          for (const g of plan.groups) {
            await open(c, g.folder, g.uidValidity, true);
            const range = g.uids.join(',');
            if (input.read === true) await c.messageFlagsAdd(range, ['\\Seen'], { uid: true });
            if (input.read === false) await c.messageFlagsRemove(range, ['\\Seen'], { uid: true });
            if (input.flagged === true) await c.messageFlagsAdd(range, ['\\Flagged'], { uid: true });
            if (input.flagged === false) await c.messageFlagsRemove(range, ['\\Flagged'], { uid: true });
          }
        });
        return { marked: plan.count };
      },
    }),

    email_move: tool({
      description: `Moves messages to another folder you may organize (at most ${MAX_IDS}). Needs the user's approval.`,
      inputSchema: moveInput,
      execute: async (input) => {
        const plan = await planMove(ctx, input);
        if (isRefusal(plan)) return { error: plan.refuse };
        await imap(ctx, (c) => moveGroups(c, plan.groups, plan.to));
        return { moved: plan.count, to: plan.to };
      },
    }),

    email_delete: tool({
      description: `Deletes messages by moving them to Trash; nothing is erased (at most ${MAX_IDS}). Needs the user's approval.`,
      inputSchema: deleteInput,
      execute: async (input) => {
        const plan = await planDelete(ctx, input);
        if (isRefusal(plan)) return { error: plan.refuse };
        await imap(ctx, (c) => moveGroups(c, plan.groups, plan.trash));
        return { deleted: plan.count, movedTo: plan.trash };
      },
    }),
  };
}

/** Runs a connector tool, turning our own errors into an `{ error }` result (status errors propagate). */
function guarded(set: ToolSet): ToolSet {
  const out: ToolSet = {};
  for (const [name, t] of Object.entries(set)) {
    const exec = (t as { execute?: (i: unknown, o: unknown) => Promise<unknown> }).execute!;
    out[name] = {
      ...t,
      execute: async (input: unknown, options: unknown) => {
        try {
          return await exec(input, options);
        } catch (err) {
          if (err instanceof MailError) return { error: err.message };
          throw err;
        }
      },
    } as ToolSet[string];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Activity rows

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const num = (v: unknown) => (typeof v === 'number' ? v : undefined);
const idsCount = (i: Record<string, unknown>) => (Array.isArray(i.ids) ? i.ids.length : 0);

function searchDetail(input: unknown): string | undefined {
  const i = obj(input);
  const parts = [
    str(i.from) && `from ${str(i.from)}`,
    str(i.to) && `to ${str(i.to)}`,
    str(i.subject) && `subject "${str(i.subject)}"`,
    str(i.text) && `"${str(i.text)}"`,
    str(i.since) && `since ${str(i.since)}`,
    str(i.before) && `before ${str(i.before)}`,
    i.unread === true && 'unread',
    i.flagged === true && 'flagged',
    str(i.folder) && `in ${str(i.folder)}`,
  ].filter(Boolean);
  return parts.length ? clip(parts.join(', '), 120) : undefined;
}

export const email: Connector<EmailConfig, EmailSettings> = {
  kind: KIND,
  name: NAME,
  description: 'Search and read mail over IMAP; send, reply, move and delete with your approval.',
  untrusted: true,
  private: true,

  parseSettings,

  async connect(settings, credentials, signal) {
    const password = credentials.password ?? '';
    if (!password.trim()) throw new ConnectorError('auth', 'Give the app password.');
    // The user is connecting and nothing is stored on failure: any refused login reads as "login refused".
    await withImap(settings, password, signal, async () => undefined, true);
    try {
      await transport(settings, password).verify();
    } catch (err) {
      throw smtpError(settings, err, false, true);
    }
    return { account: accountOf(settings) };
  },

  async resources(ctx) {
    try {
      return await imap(ctx, async (c) => (await listFolders(c)).map((f): Resource => ({ id: f.path, name: f.path, writable: true, ...(f.specialUse ? { specialUse: f.specialUse } : {}) })));
    } catch (err) {
      // The connection layer turns only ConnectorErrors into a clear answer; anything else is a 500.
      if (err instanceof MailError) throw new ConnectorError('unreachable', err.message);
      throw err;
    }
  },

  parseConfig,
  initialConfig,
  usable: (config) => Boolean(config) && ((Array.isArray(config.folders) && config.folders.some((f) => f.read)) || config.send === true),

  risk: {
    email_folders: { level: 'read', describe: 'Lists the mail folders it may use.' },
    email_search: { level: 'read', describe: 'Searches mail in the allowed folders.' },
    email_read: { level: 'read', describe: 'Reads a message.' },
    email_mark: { level: 'write-local', describe: 'Marks messages read, unread or flagged.' },
    email_send: { level: 'consequential', describe: 'Sends a mail.' },
    email_reply: { level: 'consequential', describe: 'Replies to a mail.' },
    email_move: { level: 'consequential', describe: 'Moves messages to another folder.' },
    email_delete: { level: 'consequential', describe: 'Moves messages to Trash.' },
  },

  tools: (ctx) => guarded(tools(ctx)),

  async describeCall(toolName, input, ctx) {
    let plan: SendPlan | OrganizePlan | Refusal;
    try {
      if (toolName === 'email_send') plan = await planSend(ctx, input);
      else if (toolName === 'email_reply') plan = await planReply(ctx, input);
      else if (toolName === 'email_move') plan = await planMove(ctx, input);
      else if (toolName === 'email_delete') plan = await planDelete(ctx, input);
      else if (toolName === 'email_mark') plan = await planMark(ctx, input);
      else return { summary: `Use ${toolName}` };
    } catch (err) {
      if (err instanceof MailError) return { refuse: err.message } satisfies CallDescription;
      throw err;
    }
    return isRefusal(plan) ? plan : plan.card;
  },

  activity(toolName, input, output) {
    const i = obj(input);
    const o = obj(output);
    // A gated call waits for approval and may be rejected or fail: only a result says it happened.
    const done = output !== undefined && o.error === undefined;
    switch (toolName) {
      case 'email_folders':
        return { label: 'Listed mail folders' };
      case 'email_search':
        return { label: 'Searched mail', detail: searchDetail(input) };
      case 'email_read':
        return { label: 'Read mail', detail: str(o.subject) };
      case 'email_send':
        return { label: done ? 'Sent mail' : 'Send mail', detail: str(obj(o.sent).subject) ?? str(i.subject) };
      case 'email_reply':
        return { label: done ? 'Sent reply' : 'Send reply', detail: str(obj(o.sent).subject) };
      case 'email_mark': {
        const n = num(o.marked) ?? idsCount(i);
        return { label: done ? `Marked ${messagesWord(n)}` : `Mark ${messagesWord(n)}` };
      }
      case 'email_move': {
        const n = num(o.moved) ?? idsCount(i);
        return { label: done ? `Moved ${messagesWord(n)}` : `Move ${messagesWord(n)}`, detail: str(i.to) && `to ${str(i.to)}` };
      }
      case 'email_delete': {
        const n = num(o.deleted) ?? idsCount(i);
        return { label: done ? `Deleted ${messagesWord(n)}` : `Delete ${messagesWord(n)}` };
      }
      default:
        return undefined;
    }
  },
};
