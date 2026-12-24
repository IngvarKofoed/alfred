// Mockup only: static data and hash routing that mirror the app's routes (#/, #/new, #/approvals,
// #/usage, #/a/<id>[/tasks|/memory|/browser|/settings]).

const agents = [
  { id: 'ada', name: 'Ada', role: 'Household admin', model: 'Claude Opus 5.5', level: 'High', h: 38, unread: true, tasks: 3, browser: true, approvals: 1 },
  { id: 'scout', name: 'Scout', role: 'News and research', model: 'Gemini 3 Pro', level: 'Medium', h: 200, unread: true, tasks: 2, browser: false, approvals: 0 },
  { id: 'ledger', name: 'Ledger', role: 'Bills and budget', model: 'GPT-5.5', level: 'Low', h: 140, unread: false, tasks: 1, browser: false, approvals: 1 },
  { id: 'lisbon', name: 'Lisbon trip planner and booking helper', role: '', model: 'Claude Sonnet 5.5', level: 'Default', h: 320, unread: false, tasks: 0, browser: true, approvals: 0 },
];

const icons = {
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>',
  chev: '<svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M9 5l7 7-7 7"/></svg>',
  small: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M9 5l7 7-7 7"/></svg>',
  down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 9l6 6 6-6"/></svg>',
  chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z"/></svg>',
  tasks: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3 2"/></svg>',
  memory: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M6 3h9l4 4v14H6z"/><path d="M9 11h7M9 15h7"/></svg>',
  browser: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/></svg>',
  settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg>',
  approvals: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6z"/><path d="M9 12l2 2 4-4"/></svg>',
  usage: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M5 20V11M12 20V4M19 20v-6"/></svg>',
};

// The hive serves this page sandboxed without an origin, where localStorage throws.
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* sandboxed: keep it for this visit only */ } },
};

const state = {
  nav: 'menu',
  device: store.get('mock-device') || 'phone',
  sheet: false,
};

function route() {
  const p = location.hash.replace(/^#\/?/, '').split('/');
  if (p[0] === 'new' || p[0] === 'approvals' || p[0] === 'usage') return { view: p[0] };
  if (p[0] === 'a' && p[1]) {
    const v = ['tasks', 'memory', 'browser', 'settings'].includes(p[2]) ? p[2] : 'chat';
    return { view: v, id: p[1] };
  }
  return { view: 'home' };
}

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const mono = (a, cls = '') => `<span class="mono ${cls}" style="--h:${a.h}" aria-hidden="true">${esc(a.name[0])}</span>`;
const back = `<a href="#/" class="back" aria-label="Back to agents">${icons.back}</a>`;

/* ---------- Sidebar / agent list ---------- */
function sidebar(r) {
  const pending = agents.reduce((s, a) => s + a.approvals, 0);
  return `
  <aside class="sidebar">
    <header class="hdr"><div class="hdr-row">
      <div class="brand"><img src="icon.svg" alt="" /><h1>Alfred<small>v0.42.0</small></h1></div>
      <a href="#/new"><button class="primary">New agent</button></a>
    </div></header>
    <nav class="scroll"><div class="list">
      <a class="row" href="#/approvals" ${r.view === 'approvals' ? 'aria-current="page"' : ''}>
        <span class="glyph">${icons.approvals}</span><span class="row-text"><strong>Approvals</strong></span>
        ${pending ? `<span class="count hot" aria-label="${pending} pending">${pending}</span>` : ''}${icons.chev}
      </a>
      <a class="row" href="#/usage" ${r.view === 'usage' ? 'aria-current="page"' : ''}>
        <span class="glyph">${icons.usage}</span><span class="row-text"><strong>Usage</strong></span>${icons.chev}
      </a>
      <div class="list-section">Agents</div>
      ${agents.map((a) => `
        <a class="row" href="#/a/${a.id}" ${r.id === a.id ? 'aria-current="page"' : ''}>
          ${mono(a, 'sm')}
          <span class="row-text"><strong>${esc(a.name)}</strong><small>${a.model}</small></span>
          ${a.unread ? '<span class="unread" role="img" aria-label="Unread messages"></span>' : ''}${icons.chev}
        </a>`).join('')}
    </div></nav>
    <div class="sidebar-foot"><button>Turn on notifications</button></div>
  </aside>`;
}

/* ---------- Agent header: tabs on desktop, a view menu on the phone ---------- */
function views(a) {
  return [
    { v: 'chat', label: 'Chat', href: `#/a/${a.id}` },
    { v: 'tasks', label: 'Tasks', href: `#/a/${a.id}/tasks`, count: a.tasks },
    { v: 'memory', label: 'Memory', href: `#/a/${a.id}/memory` },
    ...(a.browser ? [{ v: 'browser', label: 'Browser', href: `#/a/${a.id}/browser` }] : []),
    { v: 'settings', label: 'Settings', href: `#/a/${a.id}/settings` },
  ];
}
const cur = (r, v) => (r.view === v ? 'aria-current="page"' : '');
const countEl = (n) => (n ? `<span class="count" aria-label="${n} active">${n}</span>` : '');

function agentHeader(a, r) {
  const vs = views(a);
  const current = vs.find((x) => x.v === r.view);
  return `
  <header class="hdr with-tabs">
    <div class="hdr-row">
      ${back}
      <div class="who">
        <a href="#/a/${a.id}" tabindex="-1" aria-hidden="true">${mono(a)}</a>
        <div class="who-text">
          <a class="who-name" href="#/a/${a.id}" title="Chat with ${esc(a.name)}">${esc(a.name)}</a>
          <a class="who-model" href="#/a/${a.id}/settings" title="Model: ${a.model}, ${a.level}. Change in Settings">${a.model} · ${a.level}${icons.small}</a>
        </div>
      </div>
      <button class="viewbtn" data-sheet>${current.label}${current.count ? ' ' + countEl(current.count) : ''}${icons.down}</button>
    </div>
    <nav class="tabs" aria-label="${esc(a.name)}">
      ${vs.map((x) => `<a href="${x.href}" ${cur(r, x.v)}>${x.label}${countEl(x.count)}</a>`).join('')}
    </nav>
  </header>`;
}

function sheet(a, r) {
  if (!state.sheet) return '';
  return `<div class="sheet-backdrop" data-close><div class="sheet" role="dialog" aria-label="Go to">
    <div class="grab"></div>
    <div class="sheet-who">${mono(a, 'sm')}<div class="who-text"><span class="who-name">${esc(a.name)}</span></div></div>
    ${views(a).map((x) => `<a href="${x.href}" ${cur(r, x.v)}>${icons[x.v]}${x.label}${countEl(x.count)}</a>`).join('')}
  </div></div>`;
}

function plainHeader(title) {
  return `<header class="hdr"><div class="hdr-row">${back}<h2 class="page-title">${title}</h2></div></header>`;
}

/* ---------- Views ---------- */
function chat(a) {
  return `
  <div class="scroll"><div class="messages">
    <div class="msg-user">Can you check whether the dentist has any slots next week?</div>
    <div class="msg-agent">
      <div class="activity">Opened the clinic’s booking page</div>
      <div class="activity">Read 3 calendar events</div>
      <p style="margin-top:.6rem">They have two openings that fit around your calendar:</p>
      <p>Tuesday 09:30 with Dr. Holm, or Thursday 15:00 with Dr. Lund. Tuesday leaves your afternoon free before the board meeting.</p>
      <div class="meta">${a.model} · ${a.level} · 2.1k tokens</div>
    </div>
    <div class="msg-user">Tuesday. Put it in the calendar.</div>
    <div class="card approval">
      <div class="card-head"><span class="approval-head">Create a calendar event</span><span class="badge on">waiting</span></div>
      <dl class="details">
        <dt>Calendar</dt><dd>Home</dd>
        <dt>Title</dt><dd>Dentist, Dr. Holm</dd>
        <dt>When</dt><dd>Tue 5 Jan, 09:30–10:15</dd>
      </dl>
      <div class="actions"><button class="primary">Approve</button><button>Reject</button></div>
    </div>
    <div class="notice-msg"><div class="msg-label">Alfred notice · Morning brief</div>Bin collection is tomorrow. Paper and cardboard.</div>
  </div></div>
  <form class="composer" onsubmit="return false"><textarea placeholder="Message ${esc(a.name)}"></textarea><button class="primary">Send</button></form>`;
}

function tasks(a) {
  const list = [
    ['Morning brief', 'Every day at 07:00', 'Next run tomorrow 07:00', 'Last run today, $0.04', 'active'],
    ['Watch for parcel updates', 'Every 2 hours', 'Next run 14:00', 'Last run 12:00, $0.01', 'running'],
    ['Renew parking permit', 'Once, 3 Jan 09:00', 'Next run in 10 days', 'Never run', 'active'],
  ].slice(0, Math.max(a.tasks, 1));
  return `<div class="scroll"><div class="col">
    <div class="info" style="font-size:.92rem"><span style="color:var(--text)">Today $0.31 of $10.00</span><span>Last 7 days $1.94</span></div>
    ${a.tasks === 0 ? '<p class="empty">No active tasks. Ask the agent in the chat to set one up.</p>' : list.map(([t, when, next, last, st]) => `
      <section class="card">
        <div class="card-head"><h3>${t}</h3><span class="badge on">${st}</span></div>
        <div class="info"><span>${when}</span><span>${next}</span><span>${last}</span></div>
        <div class="actions"><button>Run now</button><button>Pause</button><button>Details</button><button class="danger">Cancel</button></div>
      </section>`).join('')}
  </div></div>`;
}

function memory() {
  return `<div class="scroll"><div class="col">
    <div class="files">
      <button aria-pressed="true"><span>MEMORY.md</span><small>2,814 / 4,000</small></button>
      <button><span>/memories/family.md</span><small>Names, birthdays and schools</small></button>
      <button><span>/memories/home.md</span><small>Bin days, utility accounts, the boiler</small></button>
    </div>
    <div class="editor field"><span>MEMORY.md</span><textarea># About the owner
- Lives in Aarhus with partner and two kids.
- Prefers short answers; Danish names for places.
- Dentist: Tandlægerne Holm, every 6 months.</textarea></div>
    <div class="actions"><button class="primary">Save</button><span class="muted" style="margin-left:auto;align-self:center;font-size:.85rem">2,814 / 4,000</span></div>
    <h3 class="section-title">Changes</h3>
    <p class="muted" style="font-size:.88rem">Today 09:12, from chat: added “Dentist: Tandlægerne Holm”.</p>
  </div></div>`;
}

function browser() {
  return `<div class="browser">
    <div class="browser-bar"><span class="muted" style="font-size:.88rem">The agent has control. You’re watching.</span><button class="primary">Take control</button></div>
    <div class="screen"><div class="url">booking.tandlaegerne-holm.dk/ledige-tider</div>
      <div class="page"><b>Ledige tider</b><div class="fake"></div><div class="fake"></div><div class="fake"></div><div class="fakebtn"></div></div>
    </div>
  </div>`;
}

function settings(a) {
  const isNew = !a;
  return `<div class="scroll"><div class="col">
    <label class="field"><span>Name</span><input value="${isNew ? '' : esc(a.name)}" placeholder="e.g. Ada" /></label>
    <label class="field"><span>Instructions</span><textarea rows="5" placeholder="Who the agent is and how it should behave">${isNew ? '' : 'You run the household admin: calendar, bills, appointments. Be brief.'}</textarea></label>
    <div class="picker">
      <label class="field"><span>Provider</span><select><option>Anthropic</option></select></label>
      <label class="field"><span>Model</span><select><option>${isNew ? 'Claude Opus 5.5' : a.model}</option></select></label>
      <label class="field"><span>Level</span><select><option>${isNew ? 'Default' : a.level}</option></select></label>
    </div>
    ${isNew ? '' : `
    <div class="group">
      <h3 class="section-title" style="margin:0">Computer</h3>
      <div class="switch-row"><div>Agent computer<small class="muted" style="display:block;font-size:.82rem">A Linux container for code. Off.</small></div><span class="switch"></span></div>
    </div>
    <div class="group">
      <h3 class="section-title" style="margin:0">Browser</h3>
      <div class="switch-row"><div>Agent browser<small class="muted" style="display:block;font-size:.82rem">${a.browser ? 'Running' : 'Off'}</small></div><span class="switch ${a.browser ? 'on' : ''}"></span></div>
    </div>`}
    <div class="actions"><button class="primary">${isNew ? 'Create agent' : 'Save'}</button><button class="ghost">Cancel</button>${isNew ? '' : '<button class="danger" style="margin-left:auto">Delete agent</button>'}</div>
  </div></div>`;
}

function approvals() {
  return `<div class="scroll"><div class="col">
    ${[agents[0], agents[2]].map((a, i) => `
      <div class="card approval">
        <div class="origin">${mono(a, 'sm')}<strong>${a.name}</strong><span>${i ? 'Task: Pay the electricity bill' : 'Chat'}</span><span>${i ? '2 h ago' : '4 min ago'}</span></div>
        <div class="approval-head">${i ? 'Send an email' : 'Create a calendar event'}</div>
        <dl class="details">${i
          ? '<dt>To</dt><dd>kundeservice@elselskab.dk</dd><dt>Subject</dt><dd>Invoice 20431</dd><dt>Body</dt><dd>Hello, please confirm the December invoice was paid by direct debit.</dd>'
          : '<dt>Calendar</dt><dd>Home</dd><dt>Title</dt><dd>Dentist, Dr. Holm</dd><dt>When</dt><dd>Tue 5 Jan, 09:30–10:15</dd>'}</dl>
        <div class="actions"><button class="primary">Approve</button><button>Reject</button></div>
      </div>`).join('')}
  </div></div>`;
}

function usage() {
  return `<div class="scroll"><div class="col">
    <div class="range" role="tablist"><button aria-selected="false">Today</button><button aria-selected="true">7 days</button><button aria-selected="false">30 days</button></div>
    <div class="total"><div><span class="big">$6.48</span><span class="label">Last 7 days</span></div><div class="muted">1.9M tokens</div></div>
    ${agents.slice(0, 3).map((a, i) => `
      <section class="card">
        <div class="usage-head">${mono(a, 'sm')}<h3><a href="#/a/${a.id}">${a.name}</a></h3><strong>$${['3.12', '2.41', '0.95'][i]}</strong></div>
        <table><thead><tr><th>Source</th><th>Cost</th></tr></thead><tbody>
          <tr><td>Chat</td><td>$${['2.20', '1.10', '0.61'][i]}</td></tr>
          <tr><td>Morning brief</td><td>$${['0.92', '1.31', '0.34'][i]}</td></tr>
        </tbody></table>
      </section>`).join('')}
  </div></div>`;
}

/* ---------- Render ---------- */
function render() {
  const r = route();
  const a = r.id && agents.find((x) => x.id === r.id);
  if (a && r.view === 'browser' && !a.browser) r.view = 'chat';
  let main = '';
  if (r.view === 'home') main = '<div class="center">Choose an agent or create a new one.</div>';
  else if (r.view === 'approvals') main = plainHeader('Approvals') + approvals();
  else if (r.view === 'usage') main = plainHeader('Usage') + usage();
  else if (r.view === 'new') main = plainHeader('New agent') + settings();
  else if (a) {
    const body = { chat, tasks, memory, browser, settings }[r.view](a);
    main = agentHeader(a, r) + body + sheet(a, r);
  }

  document.getElementById('root').innerHTML = `
    <div class="app nav-${state.nav} ${r.view !== 'home' ? 'show-main' : ''}">${sidebar(r)}<main>${main}</main></div>`;

  const dev = document.getElementById('device');
  dev.className = `device ${state.device}`;
  // The status bar takes the colour of the header beneath it, as theme-color does in the app.
  dev.querySelector('.statusbar').style.background = r.view === 'home' ? 'var(--panel)' : 'var(--bg)';
  document.querySelectorAll('[data-device]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.device === state.device));
}

document.addEventListener('click', (e) => {
  const t = e.target;
  const device = t.closest('[data-device]');
  if (device) { state.device = device.dataset.device; store.set('mock-device', state.device); }
  else if (t.closest('[data-sheet]')) state.sheet = true;
  else if (t.matches('[data-close]') || (state.sheet && t.closest('.sheet a'))) state.sheet = false;
  else return;
  render();
});
addEventListener('hashchange', () => { state.sheet = false; render(); });
if (!location.hash) location.hash = '#/a/ada';
render();
