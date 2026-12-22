// fetch_page: read one public web page and return it as Markdown text.
// Refuses anything that isn't a globally routable unicast address, checked on the
// address actually connected to (see docs/specs/2026-12-22-web-access.md).
import dns from 'node:dns';
import net from 'node:net';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
import { Agent, fetch } from 'undici';

export type FetchPageResult =
  | { url: string; finalUrl: string; title: string; content: string; truncated: boolean }
  | { url: string; error: string };

const TIMEOUT_MS = 15_000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MAX_CHARS = 40_000;
const HEADERS = {
  'user-agent': 'Alfred/0.x (personal assistant)',
  accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,text/markdown;q=0.9,application/json;q=0.8,*/*;q=0.1',
};

// ---------------------------------------------------------------------------
// Address check

function parseIPv4(ip: string): number[] | null {
  if (net.isIPv4(ip) !== true) return null;
  return ip.split('.').map(Number);
}

/** Parses an IPv6 address (optionally with a trailing dotted quad) to 16 bytes. */
function parseIPv6(ip: string): number[] | null {
  const zone = ip.indexOf('%');
  if (zone !== -1) ip = ip.slice(0, zone);
  if (!net.isIPv6(ip)) return null;
  const lastColon = ip.lastIndexOf(':');
  const last = ip.slice(lastColon + 1);
  if (last.includes('.')) {
    const v4 = parseIPv4(last);
    if (!v4) return null;
    const hex = (hi: number, lo: number) => ((hi << 8) | lo).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hex(v4[0]!, v4[1]!)}:${hex(v4[2]!, v4[3]!)}`;
  }
  const toGroups = (s: string) => (s === '' ? [] : s.split(':').map((g) => parseInt(g, 16)));
  const halves = ip.split('::');
  let groups: number[];
  if (halves.length === 2) {
    const head = toGroups(halves[0]!);
    const rest = toGroups(halves[1]!);
    groups = [...head, ...new Array<number>(8 - head.length - rest.length).fill(0), ...rest];
  } else {
    groups = toGroups(ip);
  }
  if (groups.length !== 8 || groups.some((g) => !(g >= 0 && g <= 0xffff))) return null;
  return groups.flatMap((g) => [g >> 8, g & 0xff]);
}

function isPublicIPv4(b: number[]): boolean {
  const [a, c] = [b[0]!, b[1]!];
  const third = b[2]!;
  if (a === 0) return false; // 0.0.0.0/8 "this network"
  if (a === 10) return false; // private
  if (a === 100 && c >= 64 && c <= 127) return false; // CGNAT / Tailscale 100.64/10
  if (a === 127) return false; // loopback
  if (a === 169 && c === 254) return false; // link-local
  if (a === 172 && c >= 16 && c <= 31) return false; // private
  if (a === 192 && c === 0 && third === 0) return false; // IETF protocol assignments
  if (a === 192 && c === 0 && third === 2) return false; // TEST-NET-1
  if (a === 192 && c === 88 && third === 99) return false; // 6to4 relay anycast (deprecated)
  if (a === 192 && c === 168) return false; // private
  if (a === 198 && (c === 18 || c === 19)) return false; // benchmarking
  if (a === 198 && c === 51 && third === 100) return false; // TEST-NET-2
  if (a === 203 && c === 0 && third === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast 224/4, reserved 240/4, broadcast
  return true;
}

function isPublicIPv6(b: number[]): boolean {
  const word = (i: number) => (b[i]! << 8) | b[i + 1]!;
  const allZero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);

  // ::ffff:a.b.c.d IPv4-mapped
  if (allZero(0, 10) && b[10] === 0xff && b[11] === 0xff) return isPublicIPv4(b.slice(12));
  // 64:ff9b::/96 well-known NAT64 prefix
  if (word(0) === 0x0064 && word(2) === 0xff9b && allZero(4, 12)) return isPublicIPv4(b.slice(12));
  // 2002::/16 6to4: the IPv4 address is in bytes 2..5
  if (word(0) === 0x2002) return isPublicIPv4(b.slice(2, 6));

  // Only global unicast 2000::/3 is allowed. This refuses ::, ::1, IPv4-compatible
  // ::/96, 64:ff9b:1::/48, 100::/64 discard, fc00::/7, fe80::/10, ff00::/8 and the rest.
  if ((b[0]! & 0xe0) !== 0x20) return false;
  // 2001::/23 IETF protocol assignments (Teredo 2001::/32, benchmarking, ORCHID, ...)
  if (word(0) === 0x2001 && b[2]! < 0x02) return false;
  // 2001:db8::/32 documentation
  if (word(0) === 0x2001 && word(2) === 0x0db8) return false;
  // 3fff::/20 documentation
  if (word(0) === 0x3fff && b[2]! < 0x10) return false;
  return true;
}

/** True only for globally routable unicast addresses. Invalid input is false. */
export function isPublicAddress(ip: string): boolean {
  const v4 = parseIPv4(ip);
  if (v4) return isPublicIPv4(v4);
  const v6 = parseIPv6(ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip);
  if (v6) return isPublicIPv6(v6);
  return false;
}

class BlockedError extends Error {}

function blockedMessage(ip: string): string {
  return `blocked: ${ip} is a private network address`;
}

/**
 * Checks one hop before it is requested: scheme, and the host when it is an IP
 * literal (connect-time lookup is skipped for literals). Returns an error or null.
 */
function checkHop(url: URL, isAllowed: (ip: string) => boolean = isPublicAddress): string | null {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return `unsupported URL scheme ${url.protocol.replace(/:$/, '')}; only http and https are allowed`;
  }
  if (url.username || url.password) return 'URLs with credentials are not allowed';
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  if (net.isIP(host) && !isAllowed(host)) return blockedMessage(host);
  return null;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;

function makeLookup(isAllowed: (ip: string) => boolean) {
  return (hostname: string, options: dns.LookupOptions, callback: LookupCallback) => {
    dns.lookup(hostname, { family: options.family ?? 0, hints: options.hints, all: true }, (err, addresses) => {
      if (err) return callback(err, '');
      if (addresses.length === 0) return callback(Object.assign(new Error(`could not resolve ${hostname}`), { code: 'ENOTFOUND' }), '');
      // Refuse the host if any of its addresses is non-public: a mixed answer is a
      // classic rebinding trick, and a real public site never needs it.
      const bad = addresses.find((a) => !isAllowed(a.address));
      if (bad) return callback(new BlockedError(`blocked: ${hostname} resolves to ${bad.address}, a private network address`), '');
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}

function makeAgent(isAllowed: (ip: string) => boolean): Agent {
  return new Agent({
    connect: { lookup: makeLookup(isAllowed) as unknown as net.LookupFunction },
  });
}

let defaultAgent: Agent | undefined;

// ---------------------------------------------------------------------------
// Fetching

class FetchError extends Error {}

function findCause(err: unknown): { blocked?: string; code?: string; message?: string } {
  let e: unknown = err;
  let code: string | undefined;
  for (let i = 0; e && i < 6; i++) {
    if (e instanceof BlockedError) return { blocked: e.message };
    if (e instanceof FetchError) return { message: e.message };
    const c = (e as { code?: unknown }).code;
    if (typeof c === 'string' && !code) code = c;
    e = (e as { cause?: unknown }).cause;
  }
  return { code };
}

function describeError(err: unknown, hostname: string): string {
  const { blocked, code, message } = findCause(err);
  if (blocked) return blocked;
  if (message) return message;
  switch (code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `could not resolve ${hostname}`;
    case 'ECONNREFUSED':
      return `connection refused by ${hostname}`;
    case 'ECONNRESET':
      return `connection reset by ${hostname}`;
    case 'ETIMEDOUT':
    case 'UND_ERR_CONNECT_TIMEOUT':
      return `connection to ${hostname} timed out`;
  }
  if (code && /CERT|SSL|TLS/i.test(code)) return `TLS error from ${hostname} (${code})`;
  return `could not fetch ${hostname}${code ? ` (${code})` : ''}`;
}

const TEXT_TYPES = new Set(['text/plain', 'text/markdown', 'text/x-markdown', 'application/json', 'application/xml', 'text/xml']);

function isTextType(type: string): boolean {
  return TEXT_TYPES.has(type) || type.endsWith('+json') || type.endsWith('+xml');
}

function isHtmlType(type: string): boolean {
  return type === 'text/html' || type === 'application/xhtml+xml';
}

async function readCapped(body: ReadableStream<Uint8Array> | null, contentLength: string | null): Promise<Uint8Array> {
  if (contentLength && Number(contentLength) > MAX_BYTES) {
    await body?.cancel().catch(() => {});
    throw new FetchError(`page is larger than the 5 MB limit`);
  }
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new FetchError(`page is larger than the 5 MB limit`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function decode(bytes: Uint8Array, charset: string | undefined): string {
  if (charset) {
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      // unknown label: fall back to utf-8
    }
  }
  return new TextDecoder('utf-8').decode(bytes);
}

function htmlToMarkdown(html: string, finalUrl: string): { title: string; content: string } {
  const { document } = parseHTML(html);
  // linkedom documents have no base URL, so Readability leaves relative links as they are.
  // Make them absolute here, so the model can pass them to fetch_page.
  const base = (() => {
    const href = document.querySelector('base[href]')?.getAttribute('href');
    try {
      return href ? new URL(href, finalUrl) : new URL(finalUrl);
    } catch {
      return new URL(finalUrl);
    }
  })();
  for (const [selector, attr] of [['a[href]', 'href'], ['img[src]', 'src']] as const) {
    for (const el of document.querySelectorAll(selector)) {
      const value = el.getAttribute(attr);
      if (!value || value.startsWith('#')) continue;
      try {
        el.setAttribute(attr, new URL(value, base).href);
      } catch {
        // leave unparseable values as they are
      }
    }
  }
  const pageTitle = document.querySelector('title')?.textContent?.trim() ?? '';
  let article: ReturnType<Readability['parse']> = null;
  try {
    // Readability mutates the document; that's fine, we don't reuse it.
    article = new Readability(document as unknown as Document).parse();
  } catch {
    article = null;
  }
  const title = article?.title?.trim() || pageTitle || finalUrl;
  if (article?.content) {
    const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
    turndown.remove(['script', 'style', 'noscript']);
    return { title, content: turndown.turndown(article.content).trim() };
  }
  const { document: fresh } = parseHTML(html);
  for (const el of fresh.querySelectorAll('script, style, noscript')) el.remove();
  const text = (fresh.body?.textContent ?? '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
  return { title, content: text };
}

interface FetchOptions {
  /** Address predicate; tests swap it to reach a local server. */
  isAllowed?: (ip: string) => boolean;
}

async function fetchPageWith(url: string, signal: AbortSignal | undefined, opts: FetchOptions): Promise<FetchPageResult> {
  const isAllowed = opts.isAllowed ?? isPublicAddress;
  const agent = opts.isAllowed ? makeAgent(isAllowed) : (defaultAgent ??= makeAgent(isPublicAddress));
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  let current: URL;
  try {
    current = new URL(url);
  } catch {
    return { url, error: 'invalid URL' };
  }

  try {
    for (let hop = 0; ; hop++) {
      const hopError = checkHop(current, isAllowed);
      if (hopError) return { url, error: hop === 0 ? hopError : `redirect to ${current.href} refused: ${hopError}` };

      let res;
      try {
        res = await fetch(current, {
          dispatcher: agent,
          redirect: 'manual',
          headers: HEADERS,
          signal: combined,
          credentials: 'omit',
        });
      } catch (err) {
        if (combined.aborted) throw err;
        const msg = describeError(err, current.hostname);
        return { url, error: hop === 0 ? msg : `redirect to ${current.href} failed: ${msg}` };
      }

      if (res.status >= 300 && res.status < 400 && res.headers.has('location')) {
        await res.body?.cancel().catch(() => {});
        if (hop >= MAX_REDIRECTS) return { url, error: `too many redirects (more than ${MAX_REDIRECTS})` };
        try {
          current = new URL(res.headers.get('location')!, current);
        } catch {
          return { url, error: 'redirect to an invalid URL' };
        }
        continue;
      }

      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return { url, error: `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}` };
      }

      const contentType = res.headers.get('content-type') ?? '';
      const type = contentType.split(';')[0]!.trim().toLowerCase();
      const charset = /charset\s*=\s*"?([^";\s]+)/i.exec(contentType)?.[1];
      const html = isHtmlType(type);
      if (!html && !isTextType(type)) {
        await res.body?.cancel().catch(() => {});
        return { url, error: `unsupported content type ${type || '(none)'}` };
      }

      const bytes = await readCapped(res.body as ReadableStream<Uint8Array> | null, res.headers.get('content-length'));
      const text = decode(bytes, charset);
      const finalUrl = current.href;
      let { title, content } = html ? htmlToMarkdown(text, finalUrl) : { title: finalUrl, content: text };

      let truncated = false;
      if (content.length > MAX_CHARS) {
        content = `${content.slice(0, MAX_CHARS)}\n\n[Content cut at ${MAX_CHARS} characters; the page is longer.]`;
        truncated = true;
      }
      return { url, finalUrl, title, content, truncated };
    }
  } catch (err) {
    if (signal?.aborted) return { url, error: 'stopped' };
    if (timeout.aborted) return { url, error: `timed out after ${TIMEOUT_MS / 1000} s` };
    return { url, error: describeError(err, current.hostname) };
  } finally {
    if (opts.isAllowed) agent.close().catch(() => {});
  }
}

/** Fetches one public page as Markdown/text. Never throws. */
export function fetchPage(url: string, signal?: AbortSignal): Promise<FetchPageResult> {
  return fetchPageWith(url, signal, {});
}

/** Test hooks; not for production use. */
export const __testing = { fetchPageWith, checkHop, MAX_CHARS, MAX_BYTES };
