// File operations under the workspace root: list, read, raw bytes, write, changed since a time, delete.
import { constants, promises as fs } from 'node:fs';
import type { Stats } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { BadRequest, relative, resolveEntry, resolveFollow } from './paths.js';

export const READ_LIMIT = 200_000;
export const LIST_LIMIT = 1_000;
export const CHANGED_LIMIT = 1_000;
/**
 * Shown by `changed` as one entry when anything in them changed: pip/npm caches would be noise in
 * the Unlock dialog, but they must still be deleted with the rest (a write there is free too).
 */
const CHANGED_COLLAPSE = ['.home/.cache'];
/** Never removed by `remove` when a deletion leaves them empty. */
const KEEP_DIRS = ['.home'];

type EntryType = 'file' | 'dir' | 'symlink' | 'other';

function typeOf(st: Stats): EntryType {
  if (st.isSymbolicLink()) return 'symlink';
  if (st.isDirectory()) return 'dir';
  if (st.isFile()) return 'file';
  return 'other';
}

function notFound(err: unknown, what: string): never {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') throw new BadRequest(`not found: ${what}`);
  throw err;
}

function int(v: unknown, name: string, def: number, min: number, max: number): number {
  if (v === undefined || v === null) return def;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min) throw new BadRequest(`${name} must be an integer >= ${min}`);
  return Math.min(v, max);
}

export async function list(root: string, body: { path?: unknown }) {
  const p = body.path ?? '.';
  const dir = await resolveFollow(root, p);
  let names: string[];
  try {
    const st = await fs.stat(dir);
    if (!st.isDirectory()) throw new BadRequest(`not a directory: ${String(p)}`);
    names = await fs.readdir(dir);
  } catch (err) {
    if (err instanceof BadRequest) throw err;
    notFound(err, String(p));
  }
  names.sort();
  const entries = [];
  for (const name of names.slice(0, LIST_LIMIT)) {
    try {
      const st = await fs.lstat(path.join(dir, name));
      entries.push({ name, type: typeOf(st), size: st.size, modifiedAt: st.mtime.toISOString() });
    } catch {
      // removed meanwhile
    }
  }
  return { entries, truncated: names.length > LIST_LIMIT };
}

/** Text with a NUL byte in its first 8 KB is reported as binary. */
async function isBinary(file: string): Promise<boolean> {
  const fh = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).includes(0);
  } finally {
    await fh.close();
  }
}

export async function read(root: string, body: { path?: unknown; offset?: unknown; limit?: unknown }) {
  if (body.path === undefined) throw new BadRequest('path is required');
  const offset = int(body.offset, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = int(body.limit, 'limit', READ_LIMIT, 1, READ_LIMIT);
  const file = await resolveFollow(root, body.path);
  try {
    const st = await fs.stat(file);
    if (!st.isFile()) throw new BadRequest(`not a file: ${String(body.path)}`);
    if (await isBinary(file)) return { content: '', totalChars: 0, truncated: false, binary: true };
  } catch (err) {
    if (err instanceof BadRequest) throw err;
    notFound(err, String(body.path));
  }
  // Streamed, so a huge file is counted without being held in memory.
  const decoder = new StringDecoder('utf8');
  let total = 0;
  let content = '';
  const end = offset + limit;
  const take = (text: string) => {
    const from = Math.max(offset - total, 0);
    const to = Math.min(end - total, text.length);
    if (to > from) content += text.slice(from, to);
    total += text.length;
  };
  const fh = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    for await (const chunk of fh.createReadStream({ autoClose: false })) take(decoder.write(chunk as Buffer));
  } finally {
    await fh.close();
  }
  take(decoder.end());
  return { content, totalChars: total, truncated: offset + content.length < total, binary: false };
}

/**
 * Opens a regular file for `POST /files/raw`, resolved as `read` resolves paths. Anything else
 * (a directory, a FIFO, a socket, a device) or a missing file is a 400. Opened non-blocking, so
 * a FIFO swapped in after the check can't hang the open; the fstat check then refuses it.
 */
export async function openRaw(root: string, body: { path?: unknown }): Promise<{ fh: fs.FileHandle; size: number }> {
  if (body.path === undefined) throw new BadRequest('path is required');
  const file = await resolveFollow(root, body.path);
  const notFile = () => new BadRequest(`not a file: ${String(body.path)}`);
  try {
    if (!(await fs.stat(file)).isFile()) throw notFile();
  } catch (err) {
    if (err instanceof BadRequest) throw err;
    notFound(err, String(body.path));
  }
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    notFound(err, String(body.path));
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw notFile();
    return { fh, size: st.size };
  } catch (err) {
    await fh.close();
    throw err;
  }
}

export async function write(root: string, body: { path?: unknown; content?: unknown }) {
  if (body.path === undefined) throw new BadRequest('path is required');
  if (typeof body.content !== 'string') throw new BadRequest('content must be a string');
  const file = await resolveFollow(root, body.path);
  if (file === root) throw new BadRequest('path is the workspace itself');
  const existing = await fs.stat(file).catch(() => null);
  if (existing?.isDirectory()) throw new BadRequest(`is a directory: ${String(body.path)}`);
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') {
      throw new BadRequest(`a parent is not a directory: ${String(body.path)}`);
    }
    throw err;
  }
  const fh = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o644);
  try {
    await fh.writeFile(body.content, 'utf8');
  } finally {
    await fh.close();
  }
  return { ok: true, bytes: Buffer.byteLength(body.content, 'utf8') };
}

export async function changed(root: string, body: { since?: unknown }) {
  if (typeof body.since !== 'string' || Number.isNaN(Date.parse(body.since))) {
    throw new BadRequest('since must be an ISO date string');
  }
  const since = Date.parse(body.since);
  const files: { path: string; size: number; modifiedAt: string }[] = [];
  let truncated = false;
  const add = (f: { path: string; size: number; modifiedAt: string }): boolean => {
    if (files.length >= CHANGED_LIMIT) {
      truncated = true;
      return false;
    }
    files.push(f);
    return true;
  };
  /** The latest change at or after `since` anywhere under dir, or undefined. */
  const latest = async (dir: string): Promise<Date | undefined> => {
    let found: Date | undefined;
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      return undefined;
    }
    for (const name of names) {
      const full = path.join(dir, name);
      const st = await fs.lstat(full).catch(() => null);
      if (!st) continue;
      const t = st.isDirectory() ? await latest(full) : st.mtimeMs >= since ? st.mtime : undefined;
      if (t && (!found || t > found)) found = t;
    }
    return found;
  };
  /** Walks dir; returns how many entries it has. */
  const walk = async (dir: string): Promise<number> => {
    let names: string[];
    try {
      names = (await fs.readdir(dir)).sort();
    } catch {
      return 0;
    }
    for (const name of names) {
      const full = path.join(dir, name);
      const rel = relative(root, full);
      let st: Stats;
      try {
        st = await fs.lstat(full);
      } catch {
        continue;
      }
      if (st.isDirectory() && CHANGED_COLLAPSE.includes(rel)) {
        const t = await latest(full);
        if (t && !add({ path: rel, size: 0, modifiedAt: t.toISOString() })) return names.length;
      } else if (st.isDirectory()) {
        // An empty directory made since: its name can carry data too.
        const count = await walk(full);
        if (truncated) return names.length;
        if (count === 0 && st.mtimeMs >= since && !add({ path: rel, size: 0, modifiedAt: st.mtime.toISOString() })) return names.length;
      } else if (st.mtimeMs >= since) {
        if (!add({ path: rel, size: st.size, modifiedAt: st.mtime.toISOString() })) return names.length;
      }
      if (truncated) return names.length;
    }
    return names.length;
  };
  await walk(root);
  return { files, truncated };
}

export async function remove(root: string, body: { paths?: unknown }) {
  if (!Array.isArray(body.paths)) throw new BadRequest('paths must be an array of strings');
  // Check every path before deleting any.
  const targets: { input: string; full: string }[] = [];
  for (const input of body.paths) {
    const full = await resolveEntry(root, input);
    if (full === root) throw new BadRequest('cannot delete the workspace itself');
    targets.push({ input: input as string, full });
  }
  const deleted: string[] = [];
  for (const t of targets) {
    const st = await fs.lstat(t.full).catch(() => null);
    if (!st) continue;
    await fs.rm(t.full, { recursive: true, force: true });
    deleted.push(t.input);
    // Directories the deletion left empty go too: their names can carry data (`leak/data.json`).
    for (let dir = path.dirname(t.full); dir !== root && dir.startsWith(root + path.sep); dir = path.dirname(dir)) {
      if (KEEP_DIRS.includes(relative(root, dir))) break;
      try {
        await fs.rmdir(dir);
      } catch {
        break; // not empty
      }
    }
  }
  return { deleted };
}
