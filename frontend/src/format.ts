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

/** Minutes of audio with one decimal: 3.2 min. */
export function minutes(seconds: number): string {
  return `${(seconds / 60).toFixed(1)} min`;
}

/** How long ago, short: "now", "3 min", "1 h", "Yesterday", or a date. */
export function ago(iso: string, now: number = Date.now()): string {
  const then = new Date(iso);
  const ms = now - then.getTime();
  const min = Math.floor(ms / 60_000);
  if (min < 1) return 'now';
  if (min < 60) return `${min} min`;
  const today = new Date(now);
  const sameDay = then.toDateString() === today.toDateString();
  if (sameDay && ms < 24 * 3_600_000) return `${Math.floor(ms / 3_600_000)} h`;
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (then.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return then.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    ...(then.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}),
  });
}
