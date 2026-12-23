/**
 * The server's timezone (from TZ) and the time helpers that depend on it: the `[Sent …]`
 * stamps the model sees, local midnight for the daily cost cap, and reading a local time
 * such as a one-off task's `at` (docs/specs/2026-12-22-scheduled-tasks.md).
 */

/** Checks that Intl knows a timezone name. */
function isZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The process timezone (from TZ), or UTC when TZ is empty or not a known zone. */
export const timeZone = ((): string => {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  // e.g. TZ= (empty) resolves to "Etc/Unknown", which Intl rejects
  return tz && isZone(tz) ? tz : 'UTC';
})();

const stampFormat = new Intl.DateTimeFormat('en-GB', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  timeZone,
});

/** `Tue 22 Dec 2026 14:03` in the server's timezone. */
export function localTime(date: Date): string {
  return stampFormat.format(date).replace(',', '');
}

/** `[Sent Tue 22 Dec 2026 14:03, Europe/Copenhagen]`: stable per message, so earlier turns never change. */
export function sentStamp(date: Date): string {
  return `[Sent ${localTime(date)}, ${timeZone}]`;
}

const partsFormats = new Map<string, Intl.DateTimeFormat>();

/** The wall-clock fields of an instant in a timezone. */
function wallClock(date: Date, tz: string): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  let f = partsFormats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    partsFormats.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, Number(x.value)]));
  return { y: p.year!, mo: p.month!, d: p.day!, h: p.hour!, mi: p.minute!, s: p.second! };
}

/** How far the timezone is ahead of UTC at an instant, in ms. */
function offsetAt(ms: number, tz: string): number {
  const w = wallClock(new Date(ms), tz);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - Math.floor(ms / 1000) * 1000;
}

/**
 * The instant at which the wall clock in `tz` shows the given local time. A time skipped
 * by a DST change resolves to the instant just after the gap.
 */
export function zonedTime(y: number, mo: number, d: number, h: number, mi: number, s: number, tz: string): Date {
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, s);
  let ms = asUtc - offsetAt(asUtc, tz);
  ms = asUtc - offsetAt(ms, tz);
  return new Date(ms);
}

/** Local midnight (in `tz`) of the day `now` falls on. */
export function startOfLocalDay(now: Date, tz: string = timeZone): Date {
  const w = wallClock(now, tz);
  return zonedTime(w.y, w.mo, w.d, 0, 0, 0, tz);
}

/** Local midnight (in `tz`) of the calendar day `days` days before the one `now` falls on. */
export function startOfLocalDayBefore(now: Date, days: number, tz: string = timeZone): Date {
  const w = wallClock(now, tz);
  const day = new Date(Date.UTC(w.y, w.mo - 1, w.d - days));
  return zonedTime(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), 0, 0, 0, tz);
}

const LOCAL_ISO = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
const HAS_OFFSET = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * Reads an ISO timestamp. One with an offset (`Z`, `+01:00`) is taken as is; one without
 * is read as local time in `tz`. Returns undefined when it isn't a valid timestamp.
 */
export function parseTimestamp(text: string, tz: string = timeZone): Date | undefined {
  const s = text.trim();
  if (HAS_OFFSET.test(s)) {
    if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s)) return undefined;
    const d = new Date(s.replace(' ', 'T'));
    return Number.isNaN(d.getTime()) ? undefined : d;
  }
  const m = LOCAL_ISO.exec(s);
  if (!m) return undefined;
  const [y, mo, d, h, mi, sec] = m.slice(1).map((v) => Number(v ?? 0)) as [number, number, number, number, number, number];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || sec > 59) return undefined;
  // Reject dates like 31 Feb, which Date.UTC would roll over.
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCDate() !== d) return undefined;
  return zonedTime(y, mo, d, h, mi, sec, tz);
}

const pad = (n: number, w = 2) => String(Math.abs(n)).padStart(w, '0');

/** An instant as ISO 8601 with the offset of `tz`, e.g. `2027-01-07T14:00:00+01:00`. */
export function isoInZone(date: Date, tz: string = timeZone): string {
  const w = wallClock(date, tz);
  const off = Math.round(offsetAt(date.getTime(), tz) / 60_000);
  const sign = off < 0 ? '-' : '+';
  return `${w.y}-${pad(w.mo)}-${pad(w.d)}T${pad(w.h)}:${pad(w.mi)}:${pad(w.s)}${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}

/** The local calendar date of an instant in `tz`, as `YYYY-MM-DD`. */
export function localDateOf(date: Date, tz: string = timeZone): string {
  const w = wallClock(date, tz);
  return `${w.y}-${pad(w.mo)}-${pad(w.d)}`;
}
