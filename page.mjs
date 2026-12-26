// The status page's script. It reads the three files the scheduled check writes (scripts/check.mjs) and never says
// more than they show: GitHub starts that check every few hours at best, so an old check is "no problems reported",
// not "working", and a file that didn't load says so instead of looking like a quiet day.
/** The app trusts a check for the same 45 minutes (CHECKS_FRESH_MS in packages/shared/src/service-status.ts). */
const FRESH_MS = 45 * 60000;
const RANK = {operational: 0, maintenance: 1, degraded: 2, outage: 3};

export const isFresh = (status, now) => !!status?.checks && now - Date.parse(status.checks.checkedAt) < FRESH_MS;

const isOpen = i => i.state === 'active' || i.state === 'in_progress';
const isOver = i => i.state === 'resolved' || i.state === 'completed';

/** Planned maintenance starts and ends by the clock; the file still has its state from the last check. */
export function maintenanceNow(i, now) {
  if (i.impact !== 'maintenance' || isOver(i)) return i;
  if (i.ends && now >= Date.parse(i.ends)) return {...i, state: 'completed', closedAt: i.ends};
  return {...i, state: i.starts && now < Date.parse(i.starts) ? 'scheduled' : 'in_progress'};
}
/** The services with their maintenance matched to what is under way right now. */
export function servicesNow(services, incidents) {
  if (!incidents) return services;
  const under = new Set(incidents.filter(i => i.state === 'in_progress').flatMap(i => i.affects));
  return services.map(c => RANK[c.status] > RANK.maintenance ? c : {...c, status: under.has(c.id) ? 'maintenance' : 'operational'});
}

/** The line at the top of the page: the worst of every service and every open incident, even one naming no service. */
export function headline(services, incidents, fresh) {
  if (!services.length) return {text: "We can't load the status right now", cls: ''};
  const open = (incidents ?? []).filter(isOpen).map(i => ({major: RANK.outage, minor: RANK.degraded, maintenance: RANK.maintenance}[i.impact]));
  const worst = Math.max(...services.map(c => RANK[c.status] ?? 0), ...open);
  if (worst === RANK.outage) return {text: 'Part of USR is down. We are working on it.', cls: 'bad'};
  if (worst === RANK.degraded) return {text: 'Part of USR is having trouble', cls: 'warn'};
  if (worst === RANK.maintenance) return {text: 'Maintenance in progress', cls: 'info'};
  return {text: fresh ? 'Everything is working' : 'No problems reported', cls: 'ok'};
}

/** The word beside one service. */
export function serviceState(c, fresh) {
  if (c.status === 'outage') return {text: 'Down', cls: 'bad'};
  if (c.status === 'degraded') return {text: 'Having trouble', cls: 'warn'};
  if (c.status === 'maintenance') return {text: 'Maintenance', cls: 'info'};
  if (!c.monitored) return {text: 'No problems reported', cls: 'ok'};
  return {text: fresh ? 'Working' : 'Working at last check', cls: 'ok'};
}

/** Total length of time ranges, counting time covered twice once (an outage and the incident about it). */
function covered(ranges) {
  let total = 0, end = -Infinity;
  for (const [from, to] of ranges.sort((a, b) => a[0] - b[0])) { total += Math.max(0, to - Math.max(from, end)); end = Math.max(end, to); }
  return total;
}

/** One day's bar, with how much of the day was watched and how much of that it was seen down (ms). */
export function dayBar(c, dayStart, dayEnd, history, incidents, now) {
  const until = Math.min(dayEnd, now), notes = [], downs = [];
  const add = (from, to) => { from = Math.max(from, dayStart); to = Math.min(to, until); if (to > from) downs.push([from, to]); };
  if (c.monitored) for (const o of history.outages ?? []) if (o.component === c.id) add(Date.parse(o.start), o.end ? Date.parse(o.end) : now);
  for (const i of incidents) {
    if (!i.affects.includes(c.id) || i.impact === 'maintenance') continue;
    const from = Date.parse(i.openedAt), to = i.closedAt ? Date.parse(i.closedAt) : now;
    if (to < dayStart || from >= dayEnd) continue;
    notes.push(i.title);
    if (i.impact === 'major') add(from, to);
  }
  const down = covered(downs), mins = Math.round(down / 60000), problem = down > 0 || notes.length > 0;
  const since = Math.max(dayStart, Date.parse(history.startedAt)), watched = c.monitored ? Math.max(0, until - since) : 0;
  if (!watched && !problem) return {cls: '', text: c.monitored ? 'not checked yet' : 'nothing reported', watched, down};
  const text = [down ? `seen down for about ${Math.max(1, mins)} min` : notes.length ? '' : 'no downtime seen', ...notes].filter(Boolean).join(' · ');
  return {cls: mins >= 30 ? 'bad' : problem ? 'warn' : 'ok', text, watched, down: watched ? covered(downs.map(([from, to]) => [Math.max(from, since), Math.max(to, since)])) : 0};
}

/** Rounded down, so any downtime at all never reads as 100%. */
export const percent = share => `${Math.floor(share * 10000) / 100}%`;

const $ = id => document.getElementById(id);
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
const when = iso => new Date(iso).toLocaleString(undefined, {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short'});
const dayName = ms => new Date(ms).toLocaleDateString(undefined, {weekday: 'short', month: 'short', day: 'numeric'});
const ago = iso => { const m = Math.round((Date.now() - Date.parse(iso)) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} hr ago` : `on ${when(iso)}`; };
/** Local midnight `back` days ago. Counted on the calendar, so a clock change never skips or repeats a day. */
const midnight = back => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - back); return d.getTime(); };

function incidentCard(i, names) {
  const card = el('div', 'card incident'), top = el('div');
  const [cls, word] = i.state === 'resolved' ? ['resolved', 'Fixed'] : i.state === 'completed' ? ['resolved', 'Done'] : [i.impact, {major: 'Major', minor: 'Minor', maintenance: 'Maintenance'}[i.impact]];
  top.append(el('span', `tag ${cls}`, word));
  if (i.affects.length) top.append(el('span', 'muted', 'Affects ' + i.affects.map(id => names[id] ?? id).join(', ')));
  card.append(top, el('h3', null, i.title));
  if (i.impact === 'maintenance' && i.starts) card.append(el('p', 'muted', `${when(i.starts)}${i.ends ? ' to ' + when(i.ends) : ''}`));
  const list = el('ul', 'timeline');
  for (const u of i.updates) { const li = el('li'); li.append(el('b', null, u.status), el('p', null, u.message), el('span', 'muted', when(u.at))); list.append(li); }
  card.append(list);
  return card;
}

function serviceRow(c, fresh, history, incidents, days) {
  const row = el('div', 'comp'), head = el('div', 'row'), state = serviceState(c, fresh);
  head.append(el('strong', null, c.name), el('span', `state ${state.cls}`, state.text));
  row.append(head);
  // Without both files the bars could only guess, and a guess here looks like a clean record.
  if (history && incidents) {
    const bars = el('div', 'bars');
    let anything = false, watched = 0, down = 0;
    for (let back = days - 1; back >= 0; back--) {
      const start = midnight(back), bar = dayBar(c, start, midnight(back - 1), history, incidents, Date.now()), s = el('span', bar.cls);
      s.dataset.tip = `${dayName(start)}: ${bar.text}`;
      anything ||= !!bar.cls;
      watched += bar.watched; down += bar.down;
      bars.append(s);
    }
    const share = watched ? `Up ${percent(1 - down / watched)} in our checks` : '';
    bars.setAttribute('role', 'img'); bars.setAttribute('aria-label', `${c.name}, last ${days} days. ${share}`);
    const scale = el('div', 'scale muted');
    scale.append(el('span', null, `${days} days ago`), el('span', null, share), el('span', null, 'Today'));
    if (anything) row.append(bars, scale); // a row of empty bars says nothing
  }
  if (!c.monitored) row.append(el('p', 'muted', 'Not checked automatically. We post here when there is a problem.'));
  return row;
}

function pastProblems(incidents, names, startedAt) {
  if (!incidents) return [el('p', 'muted', "Couldn't load past problems. Trying again in a minute.")];
  const past = incidents.filter(isOver);
  if (!past.length) {
    const since = Date.parse(startedAt);
    const text = incidents.some(isOpen) ? 'No earlier ones reported.' : !(since > 0) ? 'None reported.'
      : since > midnight(90) ? `None reported since ${new Date(since).toLocaleDateString(undefined, {month: 'long', day: 'numeric'})}, when we started keeping track.` : 'None reported in the last 90 days.';
    return [el('p', 'muted', text)];
  }
  return past.map(i => { const d = el('details'); d.append(el('summary', null, `${dayName(Date.parse(i.openedAt))}: ${i.title}`), incidentCard(i, names)); return d; });
}

function render({status, incidents: written, history}) {
  const now = Date.now(), fresh = isFresh(status, now), incidents = written?.map(i => maintenanceNow(i, now)) ?? null;
  const services = servicesNow(status?.components ?? [], incidents), top = headline(services, incidents, fresh);
  const names = Object.fromEntries(services.map(c => [c.id, c.name]));
  const line = $('overall').lastElementChild;
  $('overall').className = `card overall ${top.cls}`;
  if (line.textContent !== top.text) line.textContent = top.text; // unchanged text would be read out again every minute
  $('checked').textContent = status?.checks ? `Last checked ${ago(status.checks.checkedAt)}.` : '';

  const section = (id, title, list) => $(id).replaceChildren(...(list.length ? [el('h2', null, title), ...list.map(i => incidentCard(i, names))] : []));
  section('active', 'Happening now', (incidents ?? []).filter(isOpen));
  section('upcoming', 'Planned maintenance', (incidents ?? []).filter(i => i.state === 'scheduled').sort((a, b) => Date.parse(a.starts) - Date.parse(b.starts)));

  const days = innerWidth < 600 ? 30 : 90;
  $('components').replaceChildren(...(services.length ? services.map(c => serviceRow(c, fresh, history, incidents, days)) : [el('p', 'muted', 'Trying again in a minute.')]));
  $('history').replaceChildren(...pastProblems(incidents, names, history?.startedAt));
}

/** What loaded last. A failed refresh keeps it, so a dropped connection never clears a problem off the page. */
const shown = {status: null, incidents: null, history: null};
async function load(path) { try { const r = await fetch(`${path}?t=${Date.now()}`, {cache: 'no-store'}); return r.ok ? await r.json() : null; } catch { return null; } }
async function refresh() {
  const [status, incidents, history] = await Promise.all(['status.json', 'incidents.json', 'history.json'].map(load));
  shown.status = status ?? shown.status;
  shown.incidents = incidents?.incidents ?? shown.incidents;
  shown.history = history ?? shown.history;
  // Keep a past problem someone opened open when the minute's refresh redraws the list.
  const open = new Set([...document.querySelectorAll('details[open] > summary')].map(s => s.textContent));
  render(shown);
  for (const s of document.querySelectorAll('details > summary')) if (open.has(s.textContent)) s.parentElement.open = true;
}

if (typeof document !== 'undefined') {
  const tip = $('tip');
  document.addEventListener('pointerover', e => {
    const text = e.target.dataset?.tip;
    tip.style.display = text ? 'block' : 'none';
    if (!text) return;
    tip.textContent = text;
    const r = e.target.getBoundingClientRect();
    tip.style.left = `${Math.min(innerWidth - tip.offsetWidth - 8, Math.max(8, r.left - tip.offsetWidth / 2))}px`;
    tip.style.top = `${r.top - tip.offsetHeight - 6}px`;
  });
  refresh(); setInterval(refresh, 60000);
}
