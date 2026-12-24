/**
 * iCloud Calendar (docs/specs/2026-12-23-connectors.md): CalDAV via `tsdav`, iCalendar via
 * `ical.js`. Reads see only the ticked calendars; create, change and delete are consequential,
 * only on calendars ticked for writing, never on events with attendees (iCloud would email
 * them), never a time change on a repeating event, and always with the etag from the read
 * (`If-Match`). Every check runs in `describeCall`, before the card, and again in `execute`.
 * ICLOUD_CALDAV_URL changes the server (tests use a local Radicale).
 */
import { createHash, randomUUID } from 'node:crypto';
import ICAL from 'ical.js';
import { tool, type ToolSet } from 'ai';
import { createAccount, type DAVAccount, type DAVCalendar, fetchCalendarObjects, fetchCalendars } from 'tsdav';
import { z } from 'zod';
import { alfredOnly } from '../notes.js';
import { isoInZone, localDateOf, parseTimestamp, timeZone, zonedTime } from '../time.js';
import { type CallDescription, type ConnectionContext, type Connector, ConnectorError, type Resource } from './types.js';

export const KIND = 'icloud_calendar';
const NAME = 'iCloud Calendar';
export const MAX_EVENTS = 200;
export const MAX_NOTES = 1_000;
export const MAX_RANGE_DAYS = 366;
const CACHE_MS = 10 * 60_000;
const CALENDARS_CACHE_MS = 60_000;
const TIMEOUT_MS = 30_000;

export const UNREACHABLE = "iCloud can't be reached right now.";
export const LOGIN_REFUSED = 'Login refused: check the Apple ID and the app-specific password.';
export const RECURRING_TIME = 'This is a repeating event: its time can only be changed on your device. Change it there.';
export const HAS_ATTENDEES = 'This event has attendees: changing or deleting it would email them, so it can only be done on your device.';
export const CHANGED = 'The event changed since you read it. Read it again with icloud_calendar_events before changing it.';

const serverUrl = () => process.env.ICLOUD_CALDAV_URL?.trim() || 'https://caldav.icloud.com';

export type CalendarConfig = { calendars: { id: string; read: boolean; write: boolean }[] };
/** Non-secret: the Apple ID. The app-specific password is the only credential. */
export type CalendarSettings = { username: string };
type Ctx = ConnectionContext<CalendarConfig, CalendarSettings>;

/** The Apple ID (settings) and password (credentials) of a call, as one login. */
const cred = (ctx: Pick<Ctx, 'settings' | 'credentials'>) => ({ username: ctx.settings?.username ?? '', password: ctx.credentials.password ?? '' });

// ---------------------------------------------------------------------------
// CalDAV access

/**
 * The Apple ID and password as used for every request: trimmed, as `connect` tests them, so a
 * password pasted with a trailing space works after connecting too (the stored copy isn't trimmed).
 */
const login = (c: Record<string, string>) => ({ username: (c.username ?? '').trim(), password: (c.password ?? '').trim() });

const authHeader = (c: Record<string, string>) => {
  const { username, password } = login(c);
  return { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` };
};

/** fetch that turns a 401 into `auth` and a network error, timeout or 5xx into `unreachable`. */
function davFetch(signal?: AbortSignal): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const s = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await fetch(input, { ...init, signal: s });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new ConnectorError('unreachable', UNREACHABLE);
    }
    if (res.status === 401) throw new ConnectorError('auth', LOGIN_REFUSED);
    if (res.status >= 500) throw new ConnectorError('unreachable', UNREACHABLE);
    return res;
  }) as typeof fetch;
}

type Entry = { account: DAVAccount; at: number; calendars?: { list: DAVCalendar[]; at: number } };
/** Discovered accounts, per server and credentials: a changed password is a new entry. */
const cache = new Map<string, Entry>();
const cacheKey = (c: Record<string, string>) =>
  `${serverUrl()}\n${login(c).username}\n${createHash('sha256').update(login(c).password).digest('hex')}`;

async function account(c: Record<string, string>, signal?: AbortSignal): Promise<Entry> {
  const key = cacheKey(c);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit;
  try {
    const acc = await createAccount({
      account: { serverUrl: serverUrl(), accountType: 'caldav', credentials: login(c) },
      headers: authHeader(c),
      fetch: davFetch(signal),
    });
    const entry = { account: acc, at: Date.now() };
    cache.set(key, entry);
    return entry;
  } catch (err) {
    cache.delete(key);
    throw classify(err, signal);
  }
}

/** Errors from tsdav that aren't ours (e.g. a discovery failure) count as unreachable. */
function classify(err: unknown, signal?: AbortSignal): unknown {
  if (err instanceof ConnectorError || signal?.aborted) return err;
  return new ConnectorError('unreachable', `${UNREACHABLE} (${err instanceof Error ? err.message : String(err)})`);
}

const isEventCalendar = (c: DAVCalendar) => !c.components?.length || c.components.includes('VEVENT');

async function calendars(c: Record<string, string>, signal?: AbortSignal, fresh = false): Promise<DAVCalendar[]> {
  const entry = await account(c, signal);
  if (!fresh && entry.calendars && Date.now() - entry.calendars.at < CALENDARS_CACHE_MS) return entry.calendars.list;
  try {
    const list = (
      await fetchCalendars({
        account: entry.account,
        headers: authHeader(c),
        fetch: davFetch(signal),
        props: {
          'd:displayname': {},
          'ca:calendar-color': {},
          'cs:getctag': {},
          'd:resourcetype': {},
          'c:supported-calendar-component-set': {},
          'd:current-user-privilege-set': {},
        },
        projectedProps: { currentUserPrivilegeSet: true },
      })
    ).filter(isEventCalendar);
    entry.calendars = { list, at: Date.now() };
    return list;
  } catch (err) {
    if (err instanceof ConnectorError && err.kind === 'auth') cache.delete(cacheKey(c));
    throw classify(err, signal);
  }
}

/** Writable unless the server lists privileges without any write privilege. */
function writable(c: DAVCalendar): boolean {
  const set = c.projectedProps?.currentUserPrivilegeSet;
  if (set === undefined || set === null) return true;
  return /"(write|writeContent|all|bind)"/.test(JSON.stringify(set));
}

const color = (c?: string) => (c && /^#[0-9a-f]{6}/i.test(c) ? c.slice(0, 7) : undefined);

function toResource(c: DAVCalendar): Resource {
  const name = typeof c.displayName === 'string' && c.displayName.trim() ? c.displayName : (c.url.split('/').filter(Boolean).at(-1) ?? c.url);
  return { id: c.url, name, ...(color(c.calendarColor) ? { color: color(c.calendarColor) } : {}), writable: writable(c) };
}

/** GETs one event object: its iCalendar text and etag. */
async function getObject(ctx: Ctx, url: string): Promise<{ data: string; etag: string } | undefined> {
  const res = await davFetch(ctx.signal)(url, { headers: authHeader(cred(ctx)) });
  if (res.status === 404 || res.status === 410) return undefined;
  if (!res.ok) throw new Error(`the server answered ${res.status}`);
  const etag = res.headers.get('etag');
  if (!etag) throw new Error('the server sent no etag for the event');
  return { data: await res.text(), etag };
}

const bareEtag = (e: string) => e.trim().replace(/^W\//, '').replace(/^"|"$/g, '');

// ---------------------------------------------------------------------------
// Config

const configSchema = z.object({
  calendars: z.array(z.object({ id: z.string().min(1), read: z.boolean(), write: z.boolean() })).max(200),
});

function parseConfig(raw: unknown, resources: Resource[]): CalendarConfig {
  const r = configSchema.safeParse(raw);
  if (!r.success) throw new Error('config must be { calendars: [{ id, read, write }] }.');
  const byId = new Map(resources.map((x) => [x.id, x]));
  const out: CalendarConfig['calendars'] = [];
  for (const c of r.data.calendars) {
    const res = byId.get(c.id);
    if (!res) throw new Error(`Unknown calendar ${c.id}.`);
    if (c.write && !res.writable) throw new Error(`The calendar "${res.name}" is read-only for this account.`);
    if (!c.read && !c.write) continue;
    if (out.some((x) => x.id === c.id)) throw new Error(`The calendar "${res.name}" is listed twice.`);
    out.push({ id: c.id, read: true, write: c.write });
  }
  return { calendars: out };
}

function initialConfig(resources: Resource[], previous?: unknown): CalendarConfig {
  const prev = configSchema.safeParse(previous);
  if (!prev.success) return { calendars: [] };
  const byId = new Map(resources.map((x) => [x.id, x]));
  return {
    calendars: prev.data.calendars
      .filter((c) => byId.has(c.id) && (c.read || c.write))
      .map((c) => ({ id: c.id, read: true, write: c.write && byId.get(c.id)!.writable })),
  };
}

const readable = (ctx: Ctx, id: string) => ctx.config.calendars.find((c) => c.id === id && c.read);
const writableId = (ctx: Ctx, id: string) => ctx.config.calendars.find((c) => c.id === id && c.write);
const slash = (u: string) => (u.endsWith('/') ? u : `${u}/`);

/** The ticked calendar an event URL belongs to (same origin, inside the calendar's collection). */
function calendarOfEvent(ctx: Ctx, id: string): string | undefined {
  let url: URL;
  try {
    url = new URL(id);
  } catch {
    return undefined;
  }
  return ctx.config.calendars.find((c) => {
    const base = new URL(slash(c.id));
    return url.origin === base.origin && url.pathname.startsWith(base.pathname) && url.pathname.length > base.pathname.length;
  })?.id;
}

// ---------------------------------------------------------------------------
// Times and text

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `2027-01-07` as a date, or undefined. */
function parseDate(text: string): { y: number; m: number; d: number } | undefined {
  const m = DATE.exec(text.trim().slice(0, 10));
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return undefined;
  return { y, m: mo, d };
}

const addDays = (x: { y: number; m: number; d: number }, n: number) => {
  const t = new Date(Date.UTC(x.y, x.m - 1, x.d + n));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
};
const dateText = (x: { y: number; m: number; d: number }) => `${x.y}-${String(x.m).padStart(2, '0')}-${String(x.d).padStart(2, '0')}`;
const icalDate = (x: { y: number; m: number; d: number }) => ICAL.Time.fromDateString(dateText(x));

/** A range bound: a timestamp (local in TZ without an offset), or a date (its local midnight; `end` the next one). */
function parseBound(text: string, end: boolean): Date | undefined {
  if (DATE.test(text.trim())) {
    const d = parseDate(text)!;
    const day = end ? addDays(d, 1) : d;
    return zonedTime(day.y, day.m, day.d, 0, 0, 0, timeZone);
  }
  return parseTimestamp(text);
}

const dayFormat = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone });
const shortDayFormat = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone });
const hourFormat = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone });
const dayOf = (d: Date) => dayFormat.format(d).replace(',', '');
const hourOf = (d: Date) => hourFormat.format(d);
/** A date-only value shown on its own day, whatever TZ (dates are local midnights). */
const dayOfDate = (x: { y: number; m: number; d: number }) => dayOf(zonedTime(x.y, x.m, x.d, 12, 0, 0, timeZone));

type Span = { start: Date; end: Date; allDay: boolean; startDate?: { y: number; m: number; d: number }; lastDate?: { y: number; m: number; d: number } };

/** "Thu 7 Jan 2027 14:00–15:00", "Thu 7 Jan 2027 (all day)". */
function spanText(s: Span): string {
  if (s.allDay && s.startDate && s.lastDate) {
    const a = dayOfDate(s.startDate);
    const b = dayOfDate(s.lastDate);
    return a === b ? `${a} (all day)` : `${a} – ${b} (all day)`;
  }
  return dayOf(s.start) === dayOf(s.end) ? `${dayOf(s.start)} ${hourOf(s.start)}–${hourOf(s.end)}` : `${dayOf(s.start)} ${hourOf(s.start)} – ${dayOf(s.end)} ${hourOf(s.end)}`;
}

/** The new span relative to the old: only the times when the day is the same. */
function moveText(from: Span, to: Span): string {
  if (!from.allDay && !to.allDay && dayOf(from.start) === dayOf(to.start) && dayOf(to.start) === dayOf(to.end)) {
    return `${hourOf(to.start)}–${hourOf(to.end)}`;
  }
  return spanText(to);
}

const DAYS: Record<string, string> = { MO: 'Monday', TU: 'Tuesday', WE: 'Wednesday', TH: 'Thursday', FR: 'Friday', SA: 'Saturday', SU: 'Sunday' };

/** "every Tuesday", "every 2 weeks", "repeating". */
function recurrenceText(vevent: ICAL.Component): string {
  const rrule = vevent.getFirstPropertyValue('rrule') as ICAL.Recur | null;
  if (!rrule) return 'repeating';
  const n = rrule.interval ?? 1;
  const unit = { DAILY: 'day', WEEKLY: 'week', MONTHLY: 'month', YEARLY: 'year' }[rrule.freq as string];
  if (!unit) return 'repeating';
  const byday = (rrule.parts?.BYDAY as string[] | undefined)?.filter((d) => /^[A-Z]{2}$/.test(d));
  if (unit === 'week' && n === 1 && byday?.length) return `every ${byday.map((d) => DAYS[d] ?? d).join(', ')}`;
  return n === 1 ? `every ${unit}` : `every ${n} ${unit}s`;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// ---------------------------------------------------------------------------
// Parsing events

type Parsed = { root: ICAL.Component; events: ICAL.Component[]; master: ICAL.Component; recurring: boolean; attendees: boolean };

function parseObject(data: string): Parsed | undefined {
  let root: ICAL.Component;
  try {
    root = new ICAL.Component(ICAL.parse(data) as never);
  } catch {
    return undefined;
  }
  for (const tz of root.getAllSubcomponents('vtimezone')) {
    try {
      ICAL.TimezoneService.register(tz);
    } catch {
      // A broken VTIMEZONE: times in it are read as floating.
    }
  }
  const events = root.getAllSubcomponents('vevent');
  const master = events.find((e) => !e.hasProperty('recurrence-id')) ?? events[0];
  if (!master) return undefined;
  const recurring = events.length > 1 || master.hasProperty('rrule') || master.hasProperty('rdate');
  const attendees = events.some((e) => e.hasProperty('attendee'));
  return { root, events, master, recurring, attendees };
}

function spanOf(start: ICAL.Time, end: ICAL.Time | null): Span {
  const allDay = start.isDate;
  const s = start.toJSDate();
  let e = end ? end.toJSDate() : allDay ? new Date(s.getTime() + 86_400_000) : s;
  if (e < s) e = s;
  if (!allDay) return { start: s, end: e, allDay };
  const startDate = { y: start.year, m: start.month, d: start.day };
  let lastDate = end && end.isDate ? addDays({ y: end.year, m: end.month, d: end.day }, -1) : startDate;
  if (dateText(lastDate) < dateText(startDate)) lastDate = startDate;
  return { start: s, end: e, allDay, startDate, lastDate };
}

const text = (c: ICAL.Component, name: string) => {
  const v = c.getFirstPropertyValue(name);
  return typeof v === 'string' ? v : '';
};

export type EventJson = {
  id: string;
  etag: string;
  calendar: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location: string;
  notes: string;
  recurring: boolean;
  hasAttendees: boolean;
};

function eventJson(base: { id: string; etag: string; calendar: string }, item: ICAL.Component, span: Span, p: Parsed): EventJson {
  return {
    ...base,
    title: text(item, 'summary'),
    start: span.allDay ? dateText(span.startDate!) : isoInZone(span.start),
    end: span.allDay ? dateText(span.lastDate!) : isoInZone(span.end),
    allDay: span.allDay,
    location: text(item, 'location'),
    notes: text(item, 'description'),
    recurring: p.recurring,
    hasAttendees: p.attendees,
  };
}

const MAX_ITERATIONS = 20_000;

/** The occurrences of one object that overlap [from, to). */
function occurrences(p: Parsed, from: Date, to: Date): { item: ICAL.Component; span: Span }[] {
  const out: { item: ICAL.Component; span: Span }[] = [];
  const overlaps = (s: Span) => s.start < to && (s.end > from || (s.end.getTime() === s.start.getTime() && s.start >= from));
  if (!p.recurring) {
    const ev = new ICAL.Event(p.master);
    const span = spanOf(ev.startDate, ev.endDate);
    if (overlaps(span)) out.push({ item: p.master, span });
    return out;
  }
  const exceptions = p.events.filter((e) => e !== p.master && e.hasProperty('recurrence-id'));
  const ev = new ICAL.Event(p.master, { exceptions } as never);
  if (!p.master.hasProperty('rrule') && !p.master.hasProperty('rdate')) {
    // Only overrides without a master rule: each stands alone.
    for (const e of p.events) {
      const x = new ICAL.Event(e);
      const span = spanOf(x.startDate, x.endDate);
      if (overlaps(span)) out.push({ item: e, span });
    }
    return out;
  }
  const it = ev.iterator();
  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const next = it.next();
    if (!next) break;
    if (next.toJSDate() >= to) break;
    const d = ev.getOccurrenceDetails(next);
    const span = spanOf(d.startDate, d.endDate);
    if (overlaps(span)) out.push({ item: d.item.component, span });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Checks shared by describeCall and execute

type Refusal = { refuse: string };
const isRefusal = (x: unknown): x is Refusal => Boolean(x && typeof x === 'object' && 'refuse' in x);

/** The account's calendars, fetched again when one of `ids` isn't in the cached list (e.g. new). */
async function calendarsWith(ctx: Ctx, ids: string[]): Promise<DAVCalendar[]> {
  const list = await calendars(cred(ctx), ctx.signal);
  const has = (l: DAVCalendar[]) => ids.every((id) => l.some((x) => slash(x.url) === slash(id)));
  return has(list) ? list : calendars(cred(ctx), ctx.signal, true);
}

async function calendarName(ctx: Ctx, id: string): Promise<string> {
  const c = (await calendarsWith(ctx, [id])).find((x) => slash(x.url) === slash(id));
  return c ? toResource(c).name : id;
}

const createInput = z.object({
  calendar: z.string().min(1).describe('The calendar id from icloud_calendar_list'),
  title: z.string().min(1).max(500),
  start: z.string().describe(`A timed event: an ISO timestamp, local in ${timeZone} without an offset. An all-day event: a date, YYYY-MM-DD.`),
  end: z.string().optional().describe('A timed event: the end time (default: 1 hour after start). An all-day event: the last day, inclusive.'),
  allDay: z.boolean().optional(),
  location: z.string().max(1_000).optional(),
  notes: z.string().max(10_000).optional(),
});
const updateInput = z.object({
  id: z.string().min(1).describe('The event id from icloud_calendar_events'),
  etag: z.string().min(1).describe('The etag from icloud_calendar_events'),
  title: z.string().min(1).max(500).optional(),
  start: z.string().optional().describe('New start, same format as the event (timestamp, or date for an all-day event)'),
  end: z.string().optional().describe('New end (all-day: last day, inclusive). Without it, a moved event keeps its length.'),
  location: z.string().max(1_000).optional().describe('An empty string removes it'),
  notes: z.string().max(10_000).optional().describe('An empty string removes them'),
});
const deleteInput = z.object({ id: z.string().min(1), etag: z.string().min(1) });

type CreatePlan = { url: string; calendarId: string; data: string; span: Span; card: CallDescription & { summary: string } };

/** Reads and checks a create call; builds the object and the card. */
async function planCreate(ctx: Ctx, raw: unknown): Promise<CreatePlan | Refusal> {
  const r = createInput.safeParse(raw);
  if (!r.success) return { refuse: `Invalid input: ${z.prettifyError(r.error)}` };
  const input = r.data;
  if (!writableId(ctx, input.calendar)) return { refuse: "That calendar isn't allowed for writing. The user can allow it in the agent's settings." };
  const vevent = new ICAL.Component('vevent');
  const ev = new ICAL.Event(vevent);
  let span: Span;
  if (input.allDay) {
    const s = parseDate(input.start);
    const last = input.end ? parseDate(input.end) : s;
    if (!s || !last) return { refuse: 'An all-day event takes dates, YYYY-MM-DD.' };
    if (dateText(last) < dateText(s)) return { refuse: 'The end date is before the start date.' };
    ev.startDate = icalDate(s);
    ev.endDate = icalDate(addDays(last, 1));
    span = spanOf(ev.startDate, ev.endDate);
  } else {
    const s = parseTimestamp(input.start);
    if (!s) return { refuse: `start must be an ISO timestamp, e.g. 2027-01-07T14:00 (local in ${timeZone}).` };
    const e = input.end ? parseTimestamp(input.end) : new Date(s.getTime() + 3_600_000);
    if (!e) return { refuse: 'end must be an ISO timestamp.' };
    if (e <= s) return { refuse: 'The end is not after the start.' };
    ev.startDate = ICAL.Time.fromJSDate(s, true);
    ev.endDate = ICAL.Time.fromJSDate(e, true);
    span = { start: s, end: e, allDay: false };
  }
  const uid = randomUUID().toUpperCase();
  ev.uid = uid;
  ev.summary = input.title;
  if (input.location) ev.location = input.location;
  if (input.notes) ev.description = input.notes;
  const now = ICAL.Time.fromJSDate(new Date(), true);
  vevent.addPropertyWithValue('dtstamp', now);
  vevent.addPropertyWithValue('created', now);
  vevent.addPropertyWithValue('sequence', 0);
  const root = new ICAL.Component('vcalendar');
  root.addPropertyWithValue('version', '2.0');
  root.addPropertyWithValue('prodid', '-//Alfred//Connectors//EN');
  root.addSubcomponent(vevent);
  const calName = await calendarName(ctx, input.calendar);
  const details: Record<string, string> = { Calendar: calName, Title: input.title, When: spanText(span) };
  if (input.location) details.Location = input.location;
  if (input.notes) details.Notes = clip(input.notes, 500);
  return {
    url: `${slash(input.calendar)}${uid}.ics`,
    calendarId: input.calendar,
    data: root.toString(),
    span,
    card: { summary: `Create event "${clip(input.title, 80)}" — ${spanText(span)} in ${calName}`, details },
  };
}

type Target = { url: string; etag: string; parsed: Parsed; calName: string; span: Span; title: string };

/** Fetches the event an update or delete names, and checks it may be changed. */
async function loadTarget(ctx: Ctx, id: string, etag: string): Promise<Target | Refusal> {
  const calId = calendarOfEvent(ctx, id);
  if (!calId) return { refuse: "That event isn't in a calendar this agent may read." };
  if (!writableId(ctx, calId)) return { refuse: "That event's calendar isn't allowed for writing. The user can allow it in the agent's settings." };
  const obj = await getObject(ctx, id);
  if (!obj) return { refuse: 'That event no longer exists.' };
  if (bareEtag(obj.etag) !== bareEtag(etag)) return { refuse: CHANGED };
  const parsed = parseObject(obj.data);
  if (!parsed) return { refuse: "That event couldn't be read." };
  if (parsed.attendees) return { refuse: HAS_ATTENDEES };
  const ev = new ICAL.Event(parsed.master);
  return { url: id, etag: obj.etag, parsed, calName: await calendarName(ctx, calId), span: spanOf(ev.startDate, ev.endDate), title: text(parsed.master, 'summary') };
}

/** "(Thu 7 Jan 2027 14:00–15:00, Personal)" or "(every Tuesday, all occurrences)". */
const whenText = (t: Target) => (t.parsed.recurring ? `${recurrenceText(t.parsed.master)}, all occurrences` : spanText(t.span));

type UpdatePlan = { target: Target; data: string; newTitle: string; card: { summary: string; details: Record<string, string> } };

async function planUpdate(ctx: Ctx, raw: unknown): Promise<UpdatePlan | Refusal> {
  const r = updateInput.safeParse(raw);
  if (!r.success) return { refuse: `Invalid input: ${z.prettifyError(r.error)}` };
  const input = r.data;
  const timeChange = input.start !== undefined || input.end !== undefined;
  if (input.title === undefined && input.location === undefined && input.notes === undefined && !timeChange) {
    return { refuse: 'Nothing to change: give title, start, end, location or notes.' };
  }
  const t = await loadTarget(ctx, input.id, input.etag);
  if (isRefusal(t)) return t;
  if (timeChange && t.parsed.recurring) return { refuse: RECURRING_TIME };

  const master = t.parsed.master;
  const ev = new ICAL.Event(master);
  const details: Record<string, string> = { Calendar: t.calName, Event: t.title || '(no title)', When: whenText(t) };
  const changes: string[] = [];
  let newSpan: Span | undefined;
  if (timeChange) {
    if (t.span.allDay) {
      const s = input.start !== undefined ? parseDate(input.start) : t.span.startDate!;
      if (!s) return { refuse: 'This is an all-day event: give dates, YYYY-MM-DD.' };
      const lengthDays = Math.round((Date.UTC(t.span.lastDate!.y, t.span.lastDate!.m - 1, t.span.lastDate!.d) - Date.UTC(t.span.startDate!.y, t.span.startDate!.m - 1, t.span.startDate!.d)) / 86_400_000);
      const last = input.end !== undefined ? parseDate(input.end) : addDays(s, lengthDays);
      if (!last) return { refuse: 'This is an all-day event: give dates, YYYY-MM-DD.' };
      if (dateText(last) < dateText(s)) return { refuse: 'The end date is before the start date.' };
      ev.startDate = icalDate(s);
      master.removeAllProperties('duration');
      ev.endDate = icalDate(addDays(last, 1));
    } else {
      const s = input.start !== undefined ? parseTimestamp(input.start) : t.span.start;
      if (!s || (input.start !== undefined && DATE.test(input.start.trim()))) return { refuse: `start must be an ISO timestamp (local in ${timeZone} without an offset).` };
      const e = input.end !== undefined ? parseTimestamp(input.end) : new Date(s.getTime() + (t.span.end.getTime() - t.span.start.getTime()));
      if (!e) return { refuse: 'end must be an ISO timestamp.' };
      if (e <= s) return { refuse: 'The end is not after the start.' };
      const zoneOf = (prop: string) => {
        const tzid = master.getFirstProperty(prop)?.getParameter('tzid');
        return typeof tzid === 'string' ? ICAL.TimezoneService.get(tzid) : undefined;
      };
      const toTime = (d: Date, zone: ICAL.Timezone | undefined | null) => {
        const u = ICAL.Time.fromJSDate(d, true);
        return zone ? u.convertToZone(zone) : u;
      };
      ev.startDate = toTime(s, zoneOf('dtstart'));
      master.removeAllProperties('duration');
      ev.endDate = toTime(e, zoneOf('dtend') ?? zoneOf('dtstart'));
    }
    newSpan = spanOf(ev.startDate, ev.endDate);
    details['New time'] = spanText(newSpan);
  }
  // Text changes go on every VEVENT of the object: the master and each occurrence moved or
  // changed on a device (RECURRENCE-ID), so "all occurrences" is true. A time change only ever
  // reaches a single, non-repeating event.
  const targets = t.parsed.recurring ? t.parsed.events : [master];
  if (input.title !== undefined) {
    for (const e of targets) e.updatePropertyWithValue('summary', input.title);
    details['New title'] = input.title;
    changes.push(`title "${clip(input.title, 60)}"`);
  }
  for (const [key, prop, label] of [['location', 'location', 'Location'], ['notes', 'description', 'Notes']] as const) {
    const v = input[key];
    if (v === undefined) continue;
    for (const e of targets) {
      if (v === '') e.removeAllProperties(prop);
      else e.updatePropertyWithValue(prop, v);
    }
    details[`New ${label.toLowerCase()}`] = v === '' ? '(removed)' : clip(v, 500);
    changes.push(label.toLowerCase());
  }
  const now = ICAL.Time.fromJSDate(new Date(), true);
  for (const e of targets) {
    const seq = Number(e.getFirstPropertyValue('sequence') ?? 0);
    e.updatePropertyWithValue('sequence', Number.isFinite(seq) ? seq + 1 : 1);
    e.updatePropertyWithValue('dtstamp', now);
    e.updatePropertyWithValue('last-modified', now);
  }

  const name = `"${clip(t.title || '(no title)', 80)}"`;
  const where = t.parsed.recurring ? `(${whenText(t)}, ${t.calName})` : `(${spanText(t.span)}, ${t.calName})`;
  let summary: string;
  if (newSpan && !changes.length) summary = `Move ${name} ${where} to ${moveText(t.span, newSpan)}`;
  else if (newSpan) summary = `Move ${name} ${where} to ${moveText(t.span, newSpan)}, and change ${changes.join(', ')}`;
  else summary = `Change ${name} ${where}: ${changes.join(', ')}`;
  return { target: t, data: t.parsed.root.toString(), newTitle: input.title ?? t.title, card: { summary, details } };
}

type DeletePlan = { target: Target; card: { summary: string; details: Record<string, string> } };

async function planDelete(ctx: Ctx, raw: unknown): Promise<DeletePlan | Refusal> {
  const r = deleteInput.safeParse(raw);
  if (!r.success) return { refuse: `Invalid input: ${z.prettifyError(r.error)}` };
  const t = await loadTarget(ctx, r.data.id, r.data.etag);
  if (isRefusal(t)) return t;
  const details: Record<string, string> = { Calendar: t.calName, Event: t.title || '(no title)', When: whenText(t) };
  return { target: t, card: { summary: `Delete "${clip(t.title || '(no title)', 80)}" (${whenText(t)}) from ${t.calName}`, details } };
}

/** PUTs or DELETEs with If-Match; a 412 means the event changed meanwhile. */
async function write(ctx: Ctx, method: 'PUT' | 'DELETE', url: string, data: string | undefined, match: { etag: string } | 'new') {
  const headers: Record<string, string> = { ...authHeader(cred(ctx)) };
  if (match === 'new') headers['if-none-match'] = '*';
  else headers['if-match'] = match.etag;
  if (data !== undefined) headers['content-type'] = 'text/calendar; charset=utf-8';
  const res = await davFetch(ctx.signal)(url, { method, headers, body: data });
  if (res.status === 412) return { error: match === 'new' ? 'An event with this id already exists.' : CHANGED };
  if (res.status === 403) return { error: 'iCloud refused the change (the calendar may be read-only).' };
  if (!res.ok) return { error: `iCloud answered ${res.status}.` };
  return { ok: true as const, etag: res.headers.get('etag') ?? undefined };
}

// ---------------------------------------------------------------------------
// Tools

const eventsInput = z.object({
  from: z.string().describe(`Start of the range: an ISO timestamp (local in ${timeZone} without an offset) or a date, YYYY-MM-DD`),
  to: z.string().describe('End of the range (exclusive): a timestamp, or a date (the range then includes that whole day)'),
  calendar: z.string().optional().describe('Only this calendar (an id from icloud_calendar_list)'),
  query: z.string().optional().describe('Only events whose title, location or notes contain this text (case ignored)'),
});

function tools(ctx: Ctx): ToolSet {
  return {
    icloud_calendar_list: tool({
      description: 'Lists the iCloud calendars you may use, with their ids, and whether you may write to them.',
      inputSchema: z.object({}),
      execute: async () => {
        const list = await calendars(cred(ctx), ctx.signal, true);
        const out = [];
        for (const c of ctx.config.calendars) {
          const found = list.find((x) => slash(x.url) === slash(c.id));
          if (found) out.push({ id: c.id, name: toResource(found).name, write: c.write });
        }
        return { calendars: out, timeZone };
      },
    }),

    icloud_calendar_events: tool({
      description:
        `Reads events from the user's iCloud calendars in a time range (at most ${MAX_RANGE_DAYS} days). Repeating events are expanded ` +
        `into occurrences. Times are in ${timeZone}; all-day events have dates, and their end is the last day. ` +
        'Each event has an id and an etag, needed to change or delete it.',
      inputSchema: eventsInput,
      execute: async (input) => {
        const from = parseBound(input.from, false);
        const to = parseBound(input.to, true);
        if (!from || !to) return alfredOnly({ error: `from and to must be ISO timestamps or dates (YYYY-MM-DD), local in ${timeZone}.` });
        if (to <= from) return alfredOnly({ error: 'to must be after from.' });
        if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * 86_400_000) return alfredOnly({ error: `The range is at most ${MAX_RANGE_DAYS} days.` });
        let ids = ctx.config.calendars.filter((c) => c.read).map((c) => c.id);
        if (input.calendar) {
          if (!readable(ctx, input.calendar)) return alfredOnly({ error: "That calendar isn't one you may read. Use an id from icloud_calendar_list." });
          ids = [input.calendar];
        }
        const list = await calendarsWith(ctx, ids);
        const q = input.query?.trim().toLowerCase();
        const events: (EventJson & { sort: number })[] = [];
        await Promise.all(
          ids.map(async (id) => {
            const cal = list.find((x) => slash(x.url) === slash(id));
            if (!cal) return;
            const name = toResource(cal).name;
            let objects;
            try {
              objects = await fetchCalendarObjects({
                calendar: cal,
                timeRange: { start: from.toISOString(), end: to.toISOString() },
                useMultiGet: false,
                headers: authHeader(cred(ctx)),
                fetch: davFetch(ctx.signal),
              });
            } catch (err) {
              throw classify(err, ctx.signal);
            }
            for (const o of objects) {
              if (typeof o.data !== 'string') continue;
              const p = parseObject(o.data);
              if (!p) continue;
              for (const { item, span } of occurrences(p, from, to)) {
                const e = eventJson({ id: o.url, etag: o.etag ?? '', calendar: name }, item, span, p);
                if (q && ![e.title, e.location, e.notes].some((s) => s.toLowerCase().includes(q))) continue;
                events.push({ ...e, sort: span.start.getTime() });
              }
            }
          }),
        );
        events.sort((a, b) => a.sort - b.sort);
        const shown = events.slice(0, MAX_EVENTS).map(({ sort: _s, ...e }) => ({ ...e, notes: e.notes.length > MAX_NOTES ? `${e.notes.slice(0, MAX_NOTES)}… [cut]` : e.notes }));
        const notesCut = events.slice(0, MAX_EVENTS).some((e) => e.notes.length > MAX_NOTES);
        const notice = [
          events.length > MAX_EVENTS ? `${MAX_EVENTS} of ${events.length} events shown; narrow the range.` : undefined,
          notesCut ? `Notes longer than ${MAX_NOTES.toLocaleString('en-US')} characters are cut.` : undefined,
        ].filter(Boolean);
        return { timeZone, events: shown, ...(notice.length ? { notice: notice.join(' ') } : {}) };
      },
    }),

    icloud_calendar_create_event: tool({
      description:
        'Creates an event in one of the user\'s iCloud calendars (one allowed for writing). Needs the user\'s approval. ' +
        'Attendees and repeating events are not supported.',
      inputSchema: createInput,
      execute: async (input) => {
        const plan = await planCreate(ctx, input);
        if (isRefusal(plan)) return { error: plan.refuse };
        const r = await write(ctx, 'PUT', plan.url, plan.data, 'new');
        if ('error' in r) return r;
        return { created: { id: plan.url, etag: r.etag ?? null, title: input.title, when: spanText(plan.span) } };
      },
    }),

    icloud_calendar_update_event: tool({
      description:
        'Changes an event: title, location, notes, or (not for repeating events) its time. Give the id and etag from ' +
        'icloud_calendar_events. Needs the user\'s approval. On a repeating event, text changes apply to all occurrences.',
      inputSchema: updateInput,
      execute: async (input) => {
        const plan = await planUpdate(ctx, input);
        if (isRefusal(plan)) return { error: plan.refuse };
        const r = await write(ctx, 'PUT', plan.target.url, plan.data, { etag: plan.target.etag });
        if ('error' in r) return r;
        return { updated: { id: plan.target.url, etag: r.etag ?? null, title: plan.newTitle } };
      },
    }),

    icloud_calendar_delete_event: tool({
      description:
        'Deletes an event (a repeating event: all occurrences). Give the id and etag from icloud_calendar_events. Needs the user\'s approval.',
      inputSchema: deleteInput,
      execute: async (input) => {
        const plan = await planDelete(ctx, input);
        if (isRefusal(plan)) return { error: plan.refuse };
        const r = await write(ctx, 'DELETE', plan.target.url, undefined, { etag: plan.target.etag });
        if ('error' in r) return r;
        return { deleted: { id: plan.target.url, title: plan.target.title } };
      },
    }),
  };
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

/** "Thu 7 Jan" or "Thu 7 Jan – Wed 13 Jan" for a range read. */
function rangeDetail(input: unknown): string | undefined {
  const i = obj(input);
  const from = str(i.from) && parseBound(str(i.from)!, false);
  const to = str(i.to) && parseBound(str(i.to)!, true);
  if (!from || !to) return undefined;
  const last = new Date(Math.max(from.getTime(), to.getTime() - 1));
  const a = shortDayFormat.format(from).replace(',', '');
  const b = shortDayFormat.format(last).replace(',', '');
  return localDateOf(from) === localDateOf(last) ? a : `${a} – ${b}`;
}

export const icloudCalendar: Connector<CalendarConfig, CalendarSettings> = {
  kind: KIND,
  name: NAME,
  description: 'Read the events of your iCloud calendars; create, change and delete them with your approval.',
  untrusted: true,
  private: true,

  parseSettings(raw) {
    const r = z.object({ username: z.string().trim().min(1).max(320) }).safeParse(raw);
    if (!r.success) throw new Error('settings must be { username } (the Apple ID).');
    return { username: r.data.username };
  },

  /** Before settings existed, the Apple ID was stored in the credentials: move it out. */
  splitStored({ settings, credentials, account }) {
    if (credentials && typeof credentials.username === 'string') {
      const { username, ...rest } = credentials;
      return { settings: { ...settings, username: username.trim() || account }, credentials: rest };
    }
    if (typeof settings.username !== 'string' || !settings.username) return { settings: { ...settings, username: account } };
    return undefined;
  },

  async connect(settings, credentials, signal) {
    const username = settings.username?.trim();
    const password = credentials.password?.trim();
    if (!username || !password) throw new ConnectorError('auth', 'Give the Apple ID and an app-specific password.');
    await calendars({ username, password }, signal, true);
    return { account: username };
  },

  async resources(ctx) {
    return (await calendars(cred(ctx), ctx.signal, true)).map(toResource);
  },

  parseConfig,
  initialConfig,
  usable: (config) => Array.isArray(config?.calendars) && config.calendars.some((c) => c.read),

  risk: {
    icloud_calendar_list: { level: 'read', describe: 'Lists the calendars it may use.' },
    icloud_calendar_events: { level: 'read', describe: 'Reads events from the allowed calendars.' },
    icloud_calendar_create_event: { level: 'consequential', describe: 'Creates an event.' },
    icloud_calendar_update_event: { level: 'consequential', describe: 'Changes an event.' },
    icloud_calendar_delete_event: { level: 'consequential', describe: 'Deletes an event.' },
  },

  tools,

  async describeCall(toolName, input, ctx) {
    let plan: CreatePlan | UpdatePlan | DeletePlan | Refusal;
    if (toolName === 'icloud_calendar_create_event') plan = await planCreate(ctx, input);
    else if (toolName === 'icloud_calendar_update_event') plan = await planUpdate(ctx, input);
    else if (toolName === 'icloud_calendar_delete_event') plan = await planDelete(ctx, input);
    else return { summary: `Use ${toolName}` };
    return isRefusal(plan) ? plan : plan.card;
  },

  activity(toolName, input, output) {
    const i = obj(input);
    const o = obj(output);
    // A write waits for approval, and may be rejected, cancelled or fail: only a result says it happened.
    const done = output !== undefined && o.error === undefined;
    switch (toolName) {
      case 'icloud_calendar_list':
        return { label: 'Listed calendars' };
      case 'icloud_calendar_events':
        return { label: 'Read calendar', detail: rangeDetail(input) };
      case 'icloud_calendar_create_event':
        return { label: done ? 'Created event' : 'Create event', detail: str(i.title) };
      case 'icloud_calendar_update_event':
        return { label: done ? 'Changed event' : 'Change event', detail: str(obj(o.updated).title) ?? str(i.title) };
      case 'icloud_calendar_delete_event':
        return { label: done ? 'Deleted event' : 'Delete event', detail: str(obj(o.deleted).title) };
      default:
        return undefined;
    }
  },
};

/** Forgets discovered accounts (tests). */
export function clearCalendarCache(): void {
  cache.clear();
}
