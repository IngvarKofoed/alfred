export function dateTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** A memory file's name without the `/memories/` in front. */
export function fileName(path: string): string {
  return path.replace(/^\/memories\//, '');
}

/** Two decimals, more for amounts that would otherwise show as $0.00. */
export function money(value: number | string): string {
  const n = Number(value);
  return `$${n > 0 && n < 0.1 ? n.toFixed(4) : n.toFixed(2)}`;
}

/** Compact token count: 950, 12.8k, 182k, 1.28M. */
export function tokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 99_950) return `${(n / 1000).toFixed(1)}k`;
  if (n < 999_500) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}
