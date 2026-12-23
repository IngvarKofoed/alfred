// Path confinement: every path a request names is resolved under the workspace root, with
// symlinks resolved, and anything that ends up outside it is refused.
import { promises as fs } from 'node:fs';
import path from 'node:path';

export class BadRequest extends Error {}

function within(root: string, p: string): boolean {
  return p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** The lexical target: relative paths are taken from the root, absolute ones must lie inside it. */
function lexical(root: string, input: unknown): string {
  if (typeof input !== 'string') throw new BadRequest('path must be a string');
  if (input.includes('\0')) throw new BadRequest('path contains a NUL byte');
  const p = path.resolve(root, input === '' ? '.' : input);
  if (!within(root, p)) throw new BadRequest(`path escapes the workspace: ${input}`);
  return p;
}

/** realpath of the deepest existing ancestor, with the missing rest appended. */
async function realish(p: string): Promise<string> {
  const rest: string[] = [];
  let cur = p;
  for (;;) {
    try {
      const real = await fs.realpath(cur);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' && (err as NodeJS.ErrnoException).code !== 'ENOTDIR') throw err;
      const parent = path.dirname(cur);
      if (parent === cur) throw err;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Resolves `input` with every symlink followed, including the last component.
 * The result may not exist yet (for writes); whatever exists of it is inside the root.
 */
export async function resolveFollow(root: string, input: unknown): Promise<string> {
  const real = await realish(lexical(root, input));
  if (!within(root, real)) throw new BadRequest(`path escapes the workspace: ${String(input)}`);
  return real;
}

/**
 * Resolves the parent with symlinks followed but leaves the last component as is, so a
 * symlink itself can be listed or deleted without touching what it points to.
 */
export async function resolveEntry(root: string, input: unknown): Promise<string> {
  const p = lexical(root, input);
  if (p === root) return root;
  const parent = await realish(path.dirname(p));
  if (!within(root, parent)) throw new BadRequest(`path escapes the workspace: ${String(input)}`);
  return path.join(parent, path.basename(p));
}

/** The path relative to the root, with '/' separators ('.' for the root). */
export function relative(root: string, p: string): string {
  return path.relative(root, p).split(path.sep).join('/') || '.';
}
