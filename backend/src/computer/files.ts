/**
 * Workspace files shown to the user (docs/specs/2026-12-23-workspace-files.md): the content-type
 * allowlist, the headers every file response carries, and image header checks for
 * `workspace_show`. Pure: no database, no execd.
 */
import { posix } from 'node:path';

/** Images that can be shown in chat and displayed in the Files dialog, by extension. */
export const IMAGE_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};

/** Sent as `text/plain`, never as what they are (HTML is only ever text). */
export const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  'txt', 'md', 'markdown', 'rst', 'csv', 'tsv', 'json', 'jsonl', 'ndjson', 'geojson',
  'py', 'pyi', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'sh', 'bash', 'zsh',
  'log', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'properties',
  'html', 'htm', 'css', 'scss', 'xml', 'sql', 'r', 'rb', 'php', 'pl', 'lua', 'go', 'rs',
  'java', 'kt', 'swift', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'diff', 'patch', 'tex', 'gitignore',
]);

/** On every file response: never sniffed, no script, nothing loaded, not embeddable elsewhere. */
export const FILE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  'cross-origin-resource-policy': 'same-origin',
};

export const SHOW_MAX_BYTES = 10 * 1024 * 1024;
export const SHOW_MAX_SVG_BYTES = 2 * 1024 * 1024;

/** The lower-case extension without the dot, or '' (a dotfile like `.bashrc` has none). */
export function extensionOf(path: string): string {
  const base = posix.basename(path);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

export type FileKind = 'image' | 'text' | 'other';

/** The type a workspace file is served as, from its extension only. */
export function fileType(path: string): { kind: FileKind; mime: string } {
  const ext = extensionOf(path);
  if (Object.hasOwn(IMAGE_TYPES, ext)) return { kind: 'image', mime: IMAGE_TYPES[ext]! };
  if (TEXT_EXTENSIONS.has(ext)) return { kind: 'text', mime: 'text/plain; charset=utf-8' };
  return { kind: 'other', mime: 'application/octet-stream' };
}

/** `Content-Disposition` with the file's name, ASCII fallback plus RFC 5987 UTF-8. */
export function disposition(type: 'attachment' | 'inline', path: string): string {
  const name = posix.basename(path) || 'file';
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export type ImageCheck = { mime: string; width?: number; height?: number } | { error: string };

const NAMES: Record<string, string> = { 'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/gif': 'GIF', 'image/webp': 'WebP', 'image/svg+xml': 'SVG' };

/**
 * Checks that the bytes are the image their extension says, and reads the size from the header
 * with no image library. A header that doesn't match the extension is refused.
 */
export function checkImage(path: string, buf: Buffer): ImageCheck {
  const mime = IMAGE_TYPES[extensionOf(path)];
  if (!mime) return { error: `Only images can be shown: ${Object.keys(IMAGE_TYPES).map((e) => `.${e}`).join(', ')}.` };
  const bad = { error: `${path} isn't a valid ${NAMES[mime]} image (its content doesn't match its extension).` };
  if (mime === 'image/svg+xml') return svgOk(buf) ? { mime } : bad;
  const size = mime === 'image/png' ? pngSize(buf) : mime === 'image/gif' ? gifSize(buf) : mime === 'image/webp' ? webpSize(buf) : jpegSize(buf);
  if (!size || size.width <= 0 || size.height <= 0) return bad;
  return { mime, ...size };
}

type Size = { width: number; height: number } | undefined;

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Signature, then the IHDR chunk first: width and height at 16 and 20. */
export function pngSize(b: Buffer): Size {
  if (b.length < 24 || !b.subarray(0, 8).equals(PNG_SIG) || b.toString('latin1', 12, 16) !== 'IHDR') return undefined;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

/** `GIF87a` or `GIF89a`, then the logical screen size, little-endian at 6 and 8. */
export function gifSize(b: Buffer): Size {
  if (b.length < 10) return undefined;
  const sig = b.toString('latin1', 0, 6);
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return undefined;
  return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
}

/** RIFF....WEBP, then one of VP8 (lossy), VP8L (lossless) or VP8X (extended). */
export function webpSize(b: Buffer): Size {
  if (b.length < 30 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') return undefined;
  const chunk = b.toString('latin1', 12, 16);
  if (chunk === 'VP8 ') {
    // Frame tag (3 bytes), then the start code 9d 01 2a, then 14-bit width and height.
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return undefined;
    return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    if (b[20] !== 0x2f) return undefined;
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') {
    return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
  }
  return undefined;
}

/** SOI, then segments up to the first SOF marker (C0–CF except C4, C8 and CC): height, then width. */
export function jpegSize(b: Buffer): Size {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return undefined;
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return undefined;
    const marker = b[i + 1]!;
    if (marker === 0xff) {
      i++; // fill byte
      continue;
    }
    // Markers without a length.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return undefined; // end of image, or scan data before any SOF
    const len = b.readUInt16BE(i + 2);
    if (len < 2) return undefined;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (i + 9 > b.length) return undefined;
      return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return undefined;
}

/** UTF-8 text starting, after an optional BOM and whitespace, with `<svg` or `<?xml`. */
export function svgOk(b: Buffer): boolean {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(b);
  } catch {
    return false;
  }
  const start = text.replace(/^\s+/, '');
  return start.startsWith('<svg') || start.startsWith('<?xml');
}
