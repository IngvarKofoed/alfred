/**
 * The iCloud Calendar connector (docs/specs/2026-12-23-connectors.md) against a local CalDAV
 * server. Skipped unless RADICALE_URL is set. To run:
 *
 *   python3 -m venv /tmp/radicale-venv && /tmp/radicale-venv/bin/pip install radicale
 *   printf 'alice:secret1\n' > /tmp/radicale-users
 *   cat > /tmp/radicale.conf <<EOF
 *   [server]
 *   hosts = 127.0.0.1:5232
 *   [auth]
 *   type = htpasswd
 *   htpasswd_filename = /tmp/radicale-users
 *   htpasswd_encryption = plain
 *   [rights]
 *   type = owner_only
 *   [storage]
 *   filesystem_folder = /tmp/radicale-collections
 *   EOF
 *   /tmp/radicale-venv/bin/radicale --config /tmp/radicale.conf &
 *   RADICALE_URL=http://127.0.0.1:5232 npx tsx --test src/icloudCalendar.test.ts   # in backend/
 *
 * RADICALE_USER and RADICALE_PASSWORD default to alice / secret1.
 */
process.env.TZ = 'Europe/Copenhagen';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, test } from 'node:test';

const url = process.env.RADICALE_URL?.replace(/\/$/, '');
const user = process.env.RADICALE_USER ?? 'alice';
const password = process.env.RADICALE_PASSWORD ?? 'secret1';
if (url) process.env.ICLOUD_CALDAV_URL = url;

const { icloudCalendar, CHANGED, HAS_ATTENDEES, RECURRING_TIME, MAX_EVENTS, clearCalendarCache } = await import('./connectors/icloudCalendar.js');
const { ConnectorError } = await import('./connectors/types.js');
type Config = import('./connectors/icloudCalendar.js').CalendarConfig;
type Ctx = import('./connectors/types.js').ConnectionContext<Config, { username: string }>;

const auth = { authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` };
const settings = { username: user };
const credentials = { password };

async function dav(method: string, path: string, body?: string, headers: Record<string, string> = {}) {
  const res = await fetch(path.startsWith('http') ? path : `${url}${path}`, { method, body, headers: { ...auth, ...headers } });
  return res;
}

async function makeCalendar(name: string): Promise<string> {
  const path = `/${user}/${randomUUID()}/`;
  const res = await dav(
    'MKCALENDAR',
    path,
    `<?xml version="1.0"?><C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:set><D:prop><D:displayname>${name}</D:displayname>` +
      '<C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set></D:prop></D:set></C:mkcalendar>',
    { 'content-type': 'application/xml' },
  );
  assert.equal(res.status, 201, `MKCALENDAR ${res.status}`);
  return `${url}${path}`;
}

const VTZ = [
  'BEGIN:VTIMEZONE',
  'TZID:Europe/Copenhagen',
  'BEGIN:DAYLIGHT',
  'TZOFFSETFROM:+0100',
  'TZOFFSETTO:+0200',
  'TZNAME:CEST',
  'DTSTART:19700329T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
  'END:DAYLIGHT',
  'BEGIN:STANDARD',
  'TZOFFSETFROM:+0200',
  'TZOFFSETTO:+0100',
  'TZNAME:CET',
  'DTSTART:19701025T030000',
  'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU',
  'END:STANDARD',
  'END:VTIMEZONE',
];

async function putEvent(calendar: string, lines: string[], withTz = false): Promise<string> {
  const id = `${calendar}${randomUUID()}.ics`;
  const uid = randomUUID();
  // `UID:SAME` in the lines (an override VEVENT) gets the event's own UID.
  const own = lines.map((l) => (l === 'UID:SAME' ? `UID:${uid}` : l));
  const body = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', ...(withTz ? VTZ : []), 'BEGIN:VEVENT', `UID:${uid}`, 'DTSTAMP:20260101T000000Z', ...own, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  const res = await dav('PUT', id, body, { 'content-type': 'text/calendar' });
  assert.ok(res.status === 201 || res.status === 204, `PUT ${res.status}`);
  return id;
}

const opts = { toolCallId: 'x', messages: [] };
type Exec = (input: unknown, o: typeof opts) => Promise<Record<string, unknown>>;

describe('iCloud Calendar against Radicale', { skip: url ? false : 'set RADICALE_URL to run' }, () => {
  let personal: string;
  let work: string;
  let ctx: Ctx;
  const run = (name: string, input: unknown) => (icloudCalendar.tools(ctx)[name] as unknown as { execute: Exec }).execute(input, opts);
  type Ev = { id: string; etag: string; title: string; start: string; end: string; allDay: boolean; recurring: boolean; hasAttendees: boolean; location: string; notes: string; calendar: string };
  const events = async (from: string, to: string, extra: object = {}) => (await run('icloud_calendar_events', { from, to, ...extra })) as { events: Ev[]; notice?: string; error?: string };

  before(async () => {
    personal = await makeCalendar('Personal');
    work = await makeCalendar('Work');
    ctx = { agentId: 'a', account: user, settings, credentials, config: { calendars: [{ id: personal, read: true, write: true }, { id: work, read: true, write: false }] } };
  });

  test('connect: a wrong password is auth, an unknown server is unreachable; resources list the calendars', async () => {
    clearCalendarCache();
    assert.deepEqual(await icloudCalendar.connect(settings, credentials), { account: user });
    await assert.rejects(icloudCalendar.connect(settings, { password: 'wrong' }), (e) => e instanceof ConnectorError && e.kind === 'auth');
    const saved = process.env.ICLOUD_CALDAV_URL;
    process.env.ICLOUD_CALDAV_URL = 'http://127.0.0.1:9';
    try {
      await assert.rejects(icloudCalendar.connect(settings, credentials), (e) => e instanceof ConnectorError && e.kind === 'unreachable');
    } finally {
      process.env.ICLOUD_CALDAV_URL = saved;
    }
    const resources = await icloudCalendar.resources!(ctx);
    const p = resources.find((r) => r.id === personal);
    assert.deepEqual(p, { id: personal, name: 'Personal', writable: true });
    assert.ok(resources.some((r) => r.id === work && r.name === 'Work'));
  });

  test('config: write implies read, unknown ids refused, empty accepted, reconnect keeps existing ticks', () => {
    const resources = [{ id: personal, name: 'Personal', writable: true }, { id: work, name: 'Work', writable: false }];
    assert.deepEqual(icloudCalendar.parseConfig({ calendars: [{ id: personal, read: false, write: true }] }, resources), { calendars: [{ id: personal, read: true, write: true }] });
    assert.deepEqual(icloudCalendar.parseConfig({ calendars: [] }, resources), { calendars: [] });
    assert.throws(() => icloudCalendar.parseConfig({ calendars: [{ id: 'x', read: true, write: false }] }, resources), /Unknown calendar/);
    assert.throws(() => icloudCalendar.parseConfig({ calendars: [{ id: work, read: true, write: true }] }, resources), /read-only/);
    assert.throws(() => icloudCalendar.parseConfig({ nope: 1 }, resources), /config must be/);
    assert.deepEqual(icloudCalendar.initialConfig(resources), { calendars: [] });
    assert.deepEqual(icloudCalendar.initialConfig([resources[0]!], { calendars: [{ id: personal, read: true, write: true }, { id: 'gone', read: true, write: false }] }), {
      calendars: [{ id: personal, read: true, write: true }],
    });
    assert.equal(icloudCalendar.usable({ calendars: [] }), false);
  });

  test('events: timed and all-day in TZ, recurrence expanded, query, unticked calendar refused', async () => {
    const cal = await makeCalendar('Reads');
    const c: Ctx = { ...ctx, config: { calendars: [{ id: cal, read: true, write: true }] } };
    await putEvent(cal, ['DTSTART:20270107T130000Z', 'DTEND:20270107T140000Z', 'SUMMARY:Dentist', 'LOCATION:Main St', 'DESCRIPTION:Bring card']);
    await putEvent(cal, ['DTSTART;VALUE=DATE:20270108', 'DTEND;VALUE=DATE:20270110', 'SUMMARY:Trip']);
    await putEvent(cal, ['DTSTART;TZID=Europe/Copenhagen:20270105T180000', 'DTEND;TZID=Europe/Copenhagen:20270105T190000', 'RRULE:FREQ=WEEKLY;BYDAY=TU', 'SUMMARY:Yoga'], true);
    const saved = ctx;
    ctx = c;
    try {
      const r = await events('2027-01-04', '2027-01-17');
      assert.deepEqual(
        r.events.map((e) => [e.title, e.start, e.end, e.allDay, e.recurring]),
        [
          ['Yoga', '2027-01-05T18:00:00+01:00', '2027-01-05T19:00:00+01:00', false, true],
          ['Dentist', '2027-01-07T14:00:00+01:00', '2027-01-07T15:00:00+01:00', false, false],
          ['Trip', '2027-01-08', '2027-01-09', true, false],
          ['Yoga', '2027-01-12T18:00:00+01:00', '2027-01-12T19:00:00+01:00', false, true],
        ],
      );
      const dentist = r.events.find((e) => e.title === 'Dentist')!;
      assert.deepEqual([dentist.location, dentist.notes, dentist.calendar, dentist.hasAttendees], ['Main St', 'Bring card', 'Reads', false]);
      assert.match(dentist.id, /\.ics$/);
      assert.ok(dentist.etag);
      // Summer time: the same local hour, another offset.
      const summer = await events('2027-07-05T00:00', '2027-07-07T00:00');
      assert.deepEqual(summer.events.map((e) => e.start), ['2027-07-06T18:00:00+02:00']);
      assert.deepEqual((await events('2027-01-04', '2027-01-17', { query: 'MAIN st' })).events.map((e) => e.title), ['Dentist']);
      assert.match((await events('2027-01-04', '2028-02-17')).error!, /at most 366 days/);
      assert.match((await events('2027-01-04', '2027-01-17', { calendar: personal })).error!, /isn't one you may read/);
    } finally {
      ctx = saved;
    }
  });

  test('events: at most 200, with a notice', async () => {
    const cal = await makeCalendar('Daily');
    await putEvent(cal, ['DTSTART:20270101T080000Z', 'DTEND:20270101T083000Z', 'RRULE:FREQ=DAILY', 'SUMMARY:Standup', `DESCRIPTION:${'x'.repeat(1_500)}`]);
    const saved = ctx;
    ctx = { ...ctx, config: { calendars: [{ id: cal, read: true, write: false }] } };
    try {
      const r = await events('2027-01-01', '2027-12-31');
      assert.equal(r.events.length, MAX_EVENTS);
      assert.match(r.notice!, /200 of 365 events shown; narrow the range\./);
      assert.match(r.notice!, /Notes longer than 1,000 characters are cut\./);
      assert.ok(r.events[0]!.notes.length < 1_100);
    } finally {
      ctx = saved;
    }
  });

  test('create: card from code; timed default 1 hour; all-day end inclusive; unticked calendar refused', async () => {
    const card = await icloudCalendar.describeCall!('icloud_calendar_create_event', { calendar: personal, title: 'Dentist', start: '2027-01-07T14:00' }, ctx);
    assert.deepEqual(card, {
      summary: 'Create event "Dentist" — Thu 7 Jan 2027 14:00–15:00 in Personal',
      details: { Calendar: 'Personal', Title: 'Dentist', When: 'Thu 7 Jan 2027 14:00–15:00' },
    });
    const made = (await run('icloud_calendar_create_event', { calendar: personal, title: 'Dentist', start: '2027-01-07T14:00' })) as { created: { id: string } };
    const got = await (await dav('GET', made.created.id)).text();
    assert.match(got, /DTSTART:20270107T130000Z/);
    assert.match(got, /DTEND:20270107T140000Z/);
    assert.doesNotMatch(got, /VTIMEZONE/);

    const allDay = await icloudCalendar.describeCall!('icloud_calendar_create_event', { calendar: personal, title: 'Trip', start: '2027-02-01', end: '2027-02-03', allDay: true }, ctx);
    assert.equal((allDay as { summary: string }).summary, 'Create event "Trip" — Mon 1 Feb 2027 – Wed 3 Feb 2027 (all day) in Personal');
    const trip = (await run('icloud_calendar_create_event', { calendar: personal, title: 'Trip', start: '2027-02-01', end: '2027-02-03', allDay: true })) as { created: { id: string } };
    const tripData = await (await dav('GET', trip.created.id)).text();
    assert.match(tripData, /DTSTART;VALUE=DATE:20270201/);
    assert.match(tripData, /DTEND;VALUE=DATE:20270204/);
    const listed = await events('2027-02-01', '2027-02-05');
    assert.deepEqual(listed.events.filter((e) => e.title === 'Trip').map((e) => [e.start, e.end]), [['2027-02-01', '2027-02-03']]);

    const refused = await icloudCalendar.describeCall!('icloud_calendar_create_event', { calendar: work, title: 'X', start: '2027-01-07T14:00' }, ctx);
    assert.match((refused as { refuse: string }).refuse, /isn't allowed for writing/);
    assert.match(String((await run('icloud_calendar_create_event', { calendar: work, title: 'X', start: '2027-01-07T14:00' })).error), /isn't allowed for writing/);
  });

  test('update: patches in place (unknown props kept, SEQUENCE bumped), etag checked, attendees and recurring time refused', async () => {
    const id = await putEvent(
      personal,
      ['DTSTART;TZID=Europe/Copenhagen:20270301T140000', 'DTEND;TZID=Europe/Copenhagen:20270301T150000', 'SUMMARY:Haircut', 'SEQUENCE:2', 'X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'DESCRIPTION:Reminder', 'END:VALARM'],
      true,
    );
    const [ev] = (await events('2027-03-01', '2027-03-01')).events.filter((e) => e.id === id);
    const card = await icloudCalendar.describeCall!('icloud_calendar_update_event', { id, etag: ev!.etag, start: '2027-03-01T15:00' }, ctx);
    assert.deepEqual(card, {
      summary: 'Move "Haircut" (Mon 1 Mar 2027 14:00–15:00, Personal) to 15:00–16:00',
      details: { Calendar: 'Personal', Event: 'Haircut', When: 'Mon 1 Mar 2027 14:00–15:00', 'New time': 'Mon 1 Mar 2027 15:00–16:00' },
    });
    const r = await run('icloud_calendar_update_event', { id, etag: ev!.etag, start: '2027-03-01T15:00', location: 'Salon' });
    assert.ok(r.updated, JSON.stringify(r));
    const data = await (await dav('GET', id)).text();
    assert.match(data, /DTSTART;TZID=Europe\/Copenhagen:20270301T150000/);
    assert.match(data, /DTEND;TZID=Europe\/Copenhagen:20270301T160000/);
    assert.match(data, /SEQUENCE:3/);
    assert.match(data, /X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC/);
    assert.match(data, /BEGIN:VALARM/);
    assert.match(data, /LOCATION:Salon/);
    assert.match(data, /LAST-MODIFIED:/);

    // The old etag no longer matches.
    const stale = await icloudCalendar.describeCall!('icloud_calendar_update_event', { id, etag: ev!.etag, title: 'X' }, ctx);
    assert.deepEqual(stale, { refuse: CHANGED });
    assert.equal((await run('icloud_calendar_update_event', { id, etag: ev!.etag, title: 'X' })).error, CHANGED);

    const meeting = await putEvent(personal, ['DTSTART:20270302T100000Z', 'DTEND:20270302T110000Z', 'SUMMARY:Meeting', 'ORGANIZER:mailto:boss@example.com', 'ATTENDEE:mailto:me@example.com']);
    const [m] = (await events('2027-03-02', '2027-03-02')).events.filter((e) => e.id === meeting);
    assert.equal(m!.hasAttendees, true);
    assert.deepEqual(await icloudCalendar.describeCall!('icloud_calendar_update_event', { id: meeting, etag: m!.etag, title: 'Y' }, ctx), { refuse: HAS_ATTENDEES });
    assert.deepEqual(await icloudCalendar.describeCall!('icloud_calendar_delete_event', { id: meeting, etag: m!.etag }, ctx), { refuse: HAS_ATTENDEES });

    // A weekly series with one occurrence moved on a device (a RECURRENCE-ID override).
    const yoga = await putEvent(personal, [
      'DTSTART:20270302T170000Z',
      'DTEND:20270302T180000Z',
      'RRULE:FREQ=WEEKLY;BYDAY=TU',
      'SUMMARY:Yoga',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:SAME',
      'DTSTAMP:20260101T000000Z',
      'RECURRENCE-ID:20270309T170000Z',
      'DTSTART:20270309T190000Z',
      'DTEND:20270309T200000Z',
      'SUMMARY:Yoga',
    ]);
    const [y] = (await events('2027-03-02', '2027-03-02')).events.filter((e) => e.id === yoga);
    assert.deepEqual(await icloudCalendar.describeCall!('icloud_calendar_update_event', { id: yoga, etag: y!.etag, start: '2027-03-02T19:00' }, ctx), { refuse: RECURRING_TIME });
    assert.equal((await run('icloud_calendar_update_event', { id: yoga, etag: y!.etag, start: '2027-03-02T19:00' })).error, RECURRING_TIME);
    const text = await icloudCalendar.describeCall!('icloud_calendar_update_event', { id: yoga, etag: y!.etag, title: 'Hot yoga' }, ctx);
    assert.equal((text as { summary: string }).summary, 'Change "Yoga" (every Tuesday, all occurrences, Personal): title "Hot yoga"');
    assert.ok((await run('icloud_calendar_update_event', { id: yoga, etag: y!.etag, title: 'Hot yoga' })).updated);
    const after = (await events('2027-03-01', '2027-03-20')).events.filter((e) => e.id === yoga);
    assert.deepEqual(after.map((e) => [e.start, e.title]), [
      ['2027-03-02T18:00:00+01:00', 'Hot yoga'],
      ['2027-03-09T20:00:00+01:00', 'Hot yoga'],
      ['2027-03-16T18:00:00+01:00', 'Hot yoga'],
    ]);
    const yogaData = await (await dav('GET', yoga)).text();
    assert.equal(yogaData.match(/SUMMARY:Hot yoga/g)?.length, 2);
    assert.equal(yogaData.match(/SEQUENCE:1/g)?.length, 2);
  });

  test('delete: card, etag, unticked calendar refused, then gone', async () => {
    const yoga = await putEvent(personal, ['DTSTART:20270405T170000Z', 'DTEND:20270405T180000Z', 'RRULE:FREQ=WEEKLY;BYDAY=MO', 'SUMMARY:Pilates']);
    const [y] = (await events('2027-04-05', '2027-04-05')).events.filter((e) => e.id === yoga);
    assert.deepEqual(await icloudCalendar.describeCall!('icloud_calendar_delete_event', { id: yoga, etag: y!.etag }, ctx), {
      summary: 'Delete "Pilates" (every Monday, all occurrences) from Personal',
      details: { Calendar: 'Personal', Event: 'Pilates', When: 'every Monday, all occurrences' },
    });
    assert.deepEqual(await icloudCalendar.describeCall!('icloud_calendar_delete_event', { id: yoga, etag: '"nope"' }, ctx), { refuse: CHANGED });
    assert.ok((await run('icloud_calendar_delete_event', { id: yoga, etag: y!.etag })).deleted);
    assert.equal((await dav('GET', yoga)).status, 404);

    const inWork = await putEvent(work, ['DTSTART:20270406T100000Z', 'DTEND:20270406T110000Z', 'SUMMARY:Review']);
    const [w] = (await events('2027-04-06', '2027-04-06')).events.filter((e) => e.id === inWork);
    assert.match((await icloudCalendar.describeCall!('icloud_calendar_delete_event', { id: inWork, etag: w!.etag }, ctx) as { refuse: string }).refuse, /isn't allowed for writing/);
    assert.match(String((await run('icloud_calendar_delete_event', { id: inWork, etag: w!.etag })).error), /isn't allowed for writing/);
    // An id outside the ticked calendars, e.g. another host, is never fetched.
    assert.match((await icloudCalendar.describeCall!('icloud_calendar_delete_event', { id: 'https://evil.example/x.ics', etag: 'x' }, ctx) as { refuse: string }).refuse, /isn't in a calendar/);
  });

  test('a wrong password during a call is auth (the connection layer then asks to reconnect)', async () => {
    const bad: Ctx = { ...ctx, credentials: { password: 'wrong' } };
    await assert.rejects(
      (icloudCalendar.tools(bad).icloud_calendar_list as unknown as { execute: Exec }).execute({}, opts),
      (e) => e instanceof ConnectorError && e.kind === 'auth',
    );
  });

  test('activity rows', () => {
    assert.deepEqual(icloudCalendar.activity!('icloud_calendar_events', { from: '2027-01-07', to: '2027-01-07' }), { label: 'Read calendar', detail: 'Thu 7 Jan' });
    assert.deepEqual(icloudCalendar.activity!('icloud_calendar_events', { from: '2027-01-07', to: '2027-01-13' }), { label: 'Read calendar', detail: 'Thu 7 Jan – Wed 13 Jan' });
    // Before its result (e.g. waiting for approval), a write isn't reported as done.
    assert.deepEqual(icloudCalendar.activity!('icloud_calendar_create_event', { title: 'Dentist' }), { label: 'Create event', detail: 'Dentist' });
    assert.deepEqual(icloudCalendar.activity!('icloud_calendar_create_event', { title: 'Dentist' }, { created: { title: 'Dentist' } }), {
      label: 'Created event',
      detail: 'Dentist',
    });
    assert.deepEqual(icloudCalendar.activity!('icloud_calendar_create_event', { title: 'Dentist' }, { error: 'x' }), { label: 'Create event', detail: 'Dentist' });
    assert.deepEqual(icloudCalendar.activity!('icloud_calendar_delete_event', {}, { deleted: { title: 'Yoga' } }), { label: 'Deleted event', detail: 'Yoga' });
    assert.deepEqual(icloudCalendar.activity!('icloud_calendar_list', {}), { label: 'Listed calendars' });
  });
});

// The input checks run before any network call, so they need no Radicale.
describe('events: input checks are Alfred-only notes', async () => {
  const { splitNotes } = await import('./notes.js');
  const stub = { config: { calendars: [{ id: 'c1', read: true, write: false }] }, settings: {}, credentials: {}, account: 'x', agentId: 'a' } as never;
  const events = async (input: object) => (icloudCalendar.tools(stub).icloud_calendar_events as unknown as { execute: Exec }).execute(input, opts);

  test('bad dates, a reversed or too long range and an unreadable calendar', async () => {
    for (const [input, re] of [
      [{ from: 'nope', to: '2027-01-02' }, /ISO timestamps/],
      [{ from: '2027-01-05', to: '2027-01-02' }, /after from/],
      [{ from: '2027-01-01', to: '2029-01-01' }, /at most 366 days/],
      [{ from: '2027-01-01', to: '2027-01-02', calendar: 'other' }, /isn't one you may read/],
    ] as const) {
      const r = splitNotes(await events(input));
      assert.deepEqual(r.outside, {});
      assert.match(String(r.notes!.error), re);
    }
  });
});
