export function dateTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** A memory file's name without the `/memories/` in front. */
export function fileName(path: string): string {
  return path.replace(/^\/memories\//, '');
}
