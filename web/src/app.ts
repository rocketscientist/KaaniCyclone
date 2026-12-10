// Owner app. Phones (under 1100 px) get one screen at a time: My places, all islands, island,
// analysis. Desktops get the design's web pages: a header and an island sidebar beside either all
// islands or one island. Updates arrive over a server-sent event stream; each refetches the screen.
import { Chart } from './chart.ts';
import { matrix, matrixLegend, sinceSummary, allIslandsAnswer, changedSince } from './matrix.ts';
import { stormPathMap, stormPathSummary, stormPathLegend, islandsMap, mapCredit } from './maps.ts';
import {
  el, s, api, ApiError, H, when, hhmm, dayPart, dayShort, dayLong, dayDate, num, max, ago, cap, catClass, catName, alertBadge, impactChip, staleSources,
  LEVEL_NAMES, LEVEL_MEANING, LEVEL_MMS, MMS_RANK,
  type IslandData, type Level, type OverviewData, type MapStorm, type Score, type Ages, type IslandSummary, type ResortSummary, type StormView, type LevelReason, type Hazard,
} from './lib.ts';

const root = document.getElementById('app')!;
let version = 0;
let render: () => Promise<void> = async () => {};
const prefs = { allSources: false, rows: 'severe' as 'severe' | 'changed' | 'all', kind: 'all' as 'all' | 'resort' | 'airport', showAll: false, mapHour: -1, satellite: false };

// Light or dark: the device's by default, or fixed by the switch and remembered on this device.
type Theme = 'auto' | 'light' | 'dark';
const THEMES: [Theme, string][] = [['auto', 'Auto'], ['light', 'Light'], ['dark', 'Dark']];
const saved = localStorage.getItem('theme');
let theme: Theme = saved === 'light' || saved === 'dark' ? saved : 'auto';
function applyTheme() {
  document.documentElement.classList.toggle('light', theme === 'light');
  document.documentElement.classList.toggle('dark', theme === 'dark');
}
applyTheme();
function themeRow(): HTMLElement {
  const seg = el('div', { class: 'segmented', role: 'group', 'aria-label': 'Appearance' });
  const draw = () =>
    seg.replaceChildren(
      ...THEMES.map(([t, lab]) => {
        const b = el('button', { 'aria-pressed': t === theme ? 'true' : 'false', title: t === 'auto' ? 'Follows this device' : false }, lab);
        b.addEventListener('click', () => {
          theme = t;
          if (t === 'auto') localStorage.removeItem('theme');
          else localStorage.setItem('theme', t);
          applyTheme();
          draw();
        });
        return b;
      }),
    );
  draw();
  return el('div', { class: 'theme-row' }, el('span', { class: 'cap' }, 'Appearance'), seg);
}
// Size observers of the screen on show; disconnected before the next screen is drawn.
let observers: ResizeObserver[] = [];
function onResize(target: Element, fn: () => void) {
  const o = new ResizeObserver(fn);
  o.observe(target);
  observers.push(o);
}

// ------------------------------------------------------------------ routing
function go(path: string) {
  history.pushState(null, '', path);
  void route();
}
window.addEventListener('popstate', () => void route());
document.addEventListener('click', (e) => {
  const a = (e.target as Element).closest('a[data-nav]');
  if (!a || e.metaKey || e.ctrlKey) return;
  e.preventDefault();
  go(a.getAttribute('href') ?? '/');
});

// Layout follows screen width, not the device: rotating or resizing switches live.
const wide = matchMedia('(min-width: 1100px)');
wide.addEventListener('change', () => void route(false));

function pick() {
  const m = /^\/(island|analysis)\/([a-z0-9-]{1,64})$/.exec(location.pathname);
  if (m) {
    const id = m[2]!;
    render = wide.matches ? () => deskIsland(id) : m[1] === 'island' ? () => islandScreen(id) : () => analysisScreen(id);
  } else if (location.pathname === '/resorts') render = wide.matches ? deskResorts : resortsScreen;
  else render = wide.matches ? deskAll : location.pathname === '/all' ? allScreen : placesScreen;
  return m;
}

async function route(top = true) {
  const m = pick();
  if (top) window.scrollTo(0, 0);
  await show();
  if (wide.matches && m?.[1] === 'analysis') document.getElementById('analysis')?.scrollIntoView();
}

async function show() {
  for (const o of observers) o.disconnect();
  observers = [];
  try {
    await render();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return loginScreen();
    root.replaceChildren(el('main', { class: 'page' }, el('p', { class: 'empty' }, e instanceof ApiError ? e.message : 'Could not load. Check the connection; this page retries when new data arrives.')));
  }
}

// ------------------------------------------------------------------ data
async function loadHome() {
  const [o, st, pl] = await Promise.all([api<OverviewData>('/api/overview'), api<{ storms: MapStorm[] }>('/api/storms'), api<{ places: { id: string; label: string }[] }>('/api/islands')]);
  version = o.version;
  const isl = o.overview.islands;
  // My places, in the owner's order; the label shows only when it says more than the island name.
  const mine = new Map<string, string | null>();
  for (const p of pl.places) {
    const r = isl.find((x) => x.id === p.id);
    if (r) mine.set(r.id, p.label && p.label !== r.name ? p.label : null);
  }
  return { o, storms: st.storms, isl, mine };
}
type Home = Awaited<ReturnType<typeof loadHome>>;
const loadResorts = () => api<OverviewData<ResortSummary>>('/api/resorts');

// The island graph runs from midnight today; the analysis from when the storm formed.
const islandData = (id: string, span: 'today' | 'storm') => api<IslandData>(`/api/island/${id}?span=${span}`);
const MALDIVES = { lat: 3.2, lon: 73.2 };
const stormName = (st: { name: string | null; id: string }) => (st.name ? cap(st.name.toLowerCase()) : st.id);
/** The storm whose centre is nearest the Maldives now: the one the pages are about. */
const mainStorm = (storms: MapStorm[]) =>
  storms.filter((x) => x.track[0]).sort((a, b) => kmBetween(MALDIVES, a.track[0]!) - kmBetween(MALDIVES, b.track[0]!))[0] ?? null;
const isResort = (d: IslandData) => !!d.island.kind && d.island.kind !== 'island';
const nearestStorm = (d: IslandData): StormView | undefined => [...d.storms].sort((a, b) => (a.closest?.km ?? 1e9) - (b.closest?.km ?? 1e9))[0];
const worstFirst = <T extends IslandSummary>(isl: T[]) => [...isl].sort((a, b) => b.maxLevel - a.maxLevel || (a.worst?.start ?? Infinity) - (b.worst?.start ?? Infinity));
const shiftH = (r: IslandSummary) => (r.worst && r.prevWorstStart ? Math.round((r.worst.start - r.prevWorstStart) / H) : 0);
const window_ = (w: { start: number; end: number }) => `${dayShort(w.start)} ${hhmm(w.start)}–${hhmm(w.end + H)}`;

function kmBetween(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const r = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lon - a.lon) * r) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

// ------------------------------------------------------------------ shared blocks
const newest = (a: Ages) => Math.max(a.models ?? 0, a.mms ?? 0, a.storms ?? 0) || null;
const chevron = () => s('svg', { width: 7, height: 12, viewBox: '0 0 7 12', 'aria-hidden': 'true' }, s('path', { d: 'M1.5 1.5 L5.5 6 L1.5 10.5', class: 'chev3' }));
const infoIcon = () =>
  s('svg', { width: 18, height: 18, viewBox: '0 0 20 20', 'aria-hidden': 'true' }, s('circle', { cx: 10, cy: 10, r: 8.5, class: 'tint-stroke' }), s('path', { d: 'M10 9 V14', class: 'tint-stroke' }), s('circle', { cx: 10, cy: 6.2, r: 1.1, class: 'tint-fill' }));

function staleBanner(ages: Ages): HTMLElement | null {
  const stale = staleSources(ages);
  return stale.length ? el('div', { class: 'stale', role: 'alert' }, `Out of date: ${stale.join(', ')} not updated in the last hour. What you see may have changed.`) : null;
}

/** Phone top bar: back link (or the app name), and either the All islands button or the data age. */
function topbar(back: { href: string; label: string } | null, ages: Ages, allButton: boolean): (HTMLElement | null)[] {
  const t = newest(ages);
  const age = t ? `Updated ${hhmm(t)} · ${ago(t)}` : 'Waiting for first data';
  const mapIcon = s('svg', { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': 'true' }, s('path', { d: 'M1.5 3.5 L5.5 2 L10.5 3.5 L14.5 2 V12.5 L10.5 14 L5.5 12.5 L1.5 14 Z M5.5 2 V12.5 M10.5 3.5 V14', class: 'tint-stroke thin' }));
  return [
    staleBanner(ages),
    el(
      'div',
      { class: 'topbar' },
      back
        ? el('a', { href: back.href, 'data-nav': true, class: 'back' }, s('svg', { width: 11, height: 18, viewBox: '0 0 11 18', 'aria-hidden': 'true' }, s('path', { d: 'M9 1.5 L2 9 L9 16.5', class: 'chev' })), back.label)
        : el('span', { class: 'brand' }, 'Storm safety'),
      allButton ? el('a', { href: '/all', 'data-nav': true, class: 'pill-btn' }, mapIcon, 'All islands') : el('span', { class: 'age' }, age),
    ),
    allButton ? el('p', { class: 'age below' }, age) : null,
  ];
}

/** MMS chips: atolls under each level (an atoll counts at its highest), and when MMS issued them. */
function alertsRow(isl: IslandSummary[], issued: number | null): HTMLElement {
  const atolls = new Map<string, Level>();
  for (const r of isl) {
    const had = atolls.get(r.atoll);
    if (r.mms && (!had || MMS_RANK[r.mms] > MMS_RANK[had])) atolls.set(r.atoll, r.mms);
  }
  const counts = new Map<Level, number>();
  for (const lv of atolls.values()) counts.set(lv, (counts.get(lv) ?? 0) + 1);
  const chips = [...counts]
    .sort((x, y) => MMS_RANK[y[0]] - MMS_RANK[x[0]])
    .map(([lv, n], k) => alertBadge(lv, k === 0 ? `${cap(lv)} alert · ${n} atoll${n > 1 ? 's' : ''}` : `${cap(lv)} · ${n}`));
  return el('div', { class: 'alerts' }, ...(chips.length ? chips : [el('span', { class: 'mms-none' }, 'No MMS alert')]), issued ? el('span', { class: 'sub' }, `MMS, issued ${when(issued)}`) : null);
}

function impactLegend(): HTMLElement {
  const more = el('button', { class: 'link' }, 'What do levels mean?');
  more.addEventListener('click', () => impactSheet());
  return el(
    'div',
    { class: 'legend' },
    el('span', { class: 'legend-h' }, 'Impact level'),
    ...[4, 3, 2, 1].map((k) => el('span', {}, impactChip(k), LEVEL_NAMES[k])),
    el('span', {}, el('span', { class: 'impact-chip lv0 blank' }), LEVEL_NAMES[0]),
    more,
  );
}

function hazardText(r: IslandSummary): string {
  if (!r.hazards.length) return 'no threshold exceeded';
  const word = (h: Hazard) =>
    h === 'storm' ? (r.maxLevel >= 4 ? 'storm-force wind' : 'inside the gale radius') : h === 'wind' || h === 'gust' ? (r.maxLevel >= 3 ? 'gale' : 'strong wind') : h === 'rain' ? 'heavy rain' : 'swell at high tide';
  return [...new Set(r.hazards.map(word))].join(' and ');
}

/** "↑ was 2, changed 18:00 · 4 h later": only what changed. The MMS square already shows the alert. */
function changeBits(r: IslandSummary): HTMLElement | null {
  const bits: (string | HTMLElement)[] = [];
  if (r.prevMaxLevel !== null && r.prevMaxLevel !== r.maxLevel) {
    const up = r.maxLevel > r.prevMaxLevel;
    bits.push(el('strong', { class: up ? 'worse' : 'better' }, `${up ? '↑' : '↓'} was ${r.prevMaxLevel}${r.asOf ? `, changed ${hhmm(r.asOf)}` : ''}`));
  }
  const sh = shiftH(r);
  if (sh) bits.push(`${Math.abs(sh)} h ${sh > 0 ? 'later' : 'earlier'}`);
  if (!bits.length) return null;
  return el('span', { class: 'row-chg' }, ...bits.flatMap((b, k) => (k ? [' · ', b] : [b])));
}

function islandRow(r: IslandSummary, label: string | null, current?: string): HTMLElement {
  return el(
    'a',
    { class: 'row', href: `/island/${r.id}`, 'data-nav': true, 'aria-current': r.id === current && 'page' },
    impactChip(r.maxLevel),
    el(
      'span',
      { class: 'grow' },
      el('span', { class: 'name' }, r.name),
      el('span', { class: 'sub row-sub' }, el('span', { class: `mms-sq mms-sq-${r.mms ?? 'none'}`, title: r.mms ? `MMS ${r.mms} alert` : 'No MMS alert' }), [r.atoll, label, hazardText(r)].filter(Boolean).join(' · ')),
      changeBits(r),
    ),
    r.worst ? el('span', { class: r.maxLevel >= 3 ? 'win hot' : 'win' }, window_(r.worst)) : null,
    chevron(),
  );
}

function searchBox(onInput: (q: string) => void, label = 'Find an island', placeholder = 'Island or atoll'): HTMLElement {
  const input = el('input', { id: 'isl-search', type: 'search', placeholder, class: 'search' });
  input.addEventListener('input', () => onInput(input.value.trim().toLowerCase()));
  return el('div', { class: 'find' }, el('label', { for: 'isl-search' }, label), input);
}

/** What the desktop sidebar lists: islands, or resorts and airports on that tab. */
interface SideList {
  rows: IslandSummary[];
  title: string;
  find: string;
  placeholder: string;
  noun: string;
  label: (r: IslandSummary) => string | null;
}

/** Search, My places, and the list worst first (12 until "Show all"). */
function islandLists(h: Home, current?: string, side?: SideList): HTMLElement[] {
  const all = side?.rows ?? h.isl;
  const label = side?.label ?? ((r: IslandSummary) => h.mine.get(r.id) ?? null);
  const list = el('div', { class: 'list' });
  const fill = (q = '') => {
    const rows = q ? all.filter((r) => r.name.toLowerCase().includes(q) || r.atoll.toLowerCase().includes(q)).slice(0, 60) : worstFirst(all).slice(0, prefs.showAll ? undefined : 12);
    list.replaceChildren(...(rows.length ? rows.map((r) => islandRow(r, label(r), current)) : [el('p', { class: 'empty' }, `No ${side?.noun ?? 'island'} or atoll by that name.`)]));
  };
  fill();
  const more = el('button', { class: 'link big' }, prefs.showAll ? 'Show fewer' : `Show all ${all.length} ${side?.noun ?? 'island'}s`);
  more.addEventListener('click', () => {
    prefs.showAll = !prefs.showAll;
    void show();
  });
  const mine = [...h.mine.keys()].map((id) => h.isl.find((r) => r.id === id)).filter((r): r is IslandSummary => !!r);
  return [
    side ? searchBox(fill, side.find, side.placeholder) : searchBox(fill),
    mine.length ? el('section', { class: 'side-sec' }, el('h2', {}, 'My places'), el('div', { class: 'list' }, ...mine.map((r) => islandRow(r, h.mine.get(r.id) ?? null, current)))) : null,
    el('section', { class: 'side-sec' }, el('h2', {}, side?.title ?? 'All islands, worst first'), list, more),
  ].filter((x): x is HTMLElement => !!x);
}

// ------------------------------------------------------------------ island blocks
function mmsLine(d: IslandData): HTMLElement {
  const a = d.topAlert;
  if (!a) return el('div', { class: 'mms-row' }, el('span', { class: 'mms-none' }, 'No MMS alert'), el('span', { class: 'sub' }, `in force for ${d.island.atoll} · checked ${ago(d.ages.mms)}`));
  const span = a.expires ? `${when(a.onset ?? a.sent)} to ${when(a.expires)}` : `from ${when(a.onset ?? a.sent)}`;
  return el('div', { class: 'mms-row' }, alertBadge(a.level), el('span', { class: 'sub' }, `MMS · ${d.island.atoll} · ${span}`));
}

/** One sentence answering "what is coming and when". Never says "safe". */
function headline(d: IslandData): string {
  const w = d.impact.worst;
  if (!w) return 'No threshold exceeded in the current forecast.';
  const by = new Set(d.impact.reason?.by ?? []);
  const lv = d.impact.maxLevel;
  const parts: string[] = [];
  if (by.has('storm')) parts.push(lv >= 4 ? 'storm-force wind' : 'the storm’s gale');
  else if (by.has('wind') || by.has('gust')) parts.push(lv >= 3 ? 'gale' : 'strong wind');
  const i = d.times.indexOf(w.start);
  const j = d.times.indexOf(w.end);
  // Same rule as the rain level (MMS amounts, 1 in 3 models), so the headline never disagrees with it.
  if (by.has('rain') || (d.rain?.level.slice(i, j + 1).some((v) => v >= 1) ?? false)) parts.push('heavy rain');
  if (by.has('sea')) parts.push('long swell at high tide');
  const what = parts.length ? parts.join(' and ') : `impact level ${lv}`;
  const peak = d.issues[0]?.peakWind;
  const inside = peak && peak.t >= w.start && peak.t <= w.end + H ? peak.t : null;
  return `${cap(what)} on ${dayPart(inside ?? w.start)}, worst ${inside ? `around ${hhmm(inside)}` : `from ${hhmm(w.start)}`}.`;
}

function heading(d: IslandData, size: 'big' | ''): HTMLElement {
  const sw = el('button', { class: 'switch', 'aria-label': 'Change island' }, `${d.island.name} · ${d.island.atoll}`, s('svg', { width: 12, height: 8, viewBox: '0 0 12 8', 'aria-hidden': 'true' }, s('path', { d: 'M1.5 1.5 L6 6 L10.5 1.5', class: 'chev' })));
  sw.addEventListener('click', () => go(isResort(d) ? '/resorts' : wide.matches ? '/' : '/all'));
  return el('div', { class: `heading ${size}` }, sw, el('h1', {}, headline(d)));
}

const MPH = 0.621371;
/** WMO Beaufort land descriptions, by the wind's km/h. */
function beaufort(kmh: number): string {
  if (kmh >= 118) return 'hurricane force on the Beaufort scale: devastation';
  if (kmh >= 103) return 'a violent storm on the Beaufort scale: widespread damage';
  if (kmh >= 89) return 'a storm on the Beaufort scale: trees uprooted, considerable damage';
  if (kmh >= 75) return 'a strong gale on the Beaufort scale: roofs and chimneys damaged';
  if (kmh >= 62) return 'a gale on the Beaufort scale: branches break and walking is hard';
  if (kmh >= 50) return 'near gale on the Beaufort scale: whole trees move, walking into the wind is hard';
  if (kmh >= 39) return 'a strong breeze on the Beaufort scale: large branches move';
  if (kmh >= 29) return 'a fresh breeze on the Beaufort scale: small trees sway';
  return 'a moderate breeze or less on the Beaufort scale';
}

/** What reached the level, in words: the hazard that set it, with its numbers. */
function hazardPhrase(k: Hazard, r: LevelReason): string {
  switch (k) {
    case 'wind':
      return `wind averages ${num(r.wind3h)} km/h over 3 hours (${num(r.wind1h)} km/h over the hour)`;
    case 'gust':
      return `gusts reach ${num(r.gust)} km/h`;
    case 'rain':
      return `rain reaches the MMS level in ${rainModels(r)} (wettest nearby hour ${num(r.rain1h)} mm, 6 hours ${num(r.rain6h)} mm)`;
    case 'sea':
      return 'long swell arrives at high tide';
    case 'storm':
      return r.levels.storm >= 4 ? 'the island is inside the storm’s 50-knot wind radius' : 'the island is inside the storm’s gale radius';
  }
}

const rainModels = (r: LevelReason) => (r.rainModels ? `${r.rainModels.n} of ${r.rainModels.of} models` : 'the forecast');

function impactDetail(d: IslandData): string {
  const r = d.impact.reason;
  if (!r) return 'No wind, rain or sea threshold is crossed in the current forecast.';
  const k = r.by[0];
  const mms = (lv: number) => (LEVEL_MMS[lv] ? `, the MMS ${LEVEL_MMS[lv]} level` : '');
  if (k === 'wind' && r.wind3h !== null) return `Wind averages ${r.wind3h} km/h (${Math.round(r.wind3h * MPH)} mph) over 3 hours${mms(r.levels.wind)}. That is ${beaufort(Math.max(r.wind3h, r.wind1h ?? 0))}.`;
  if (k === 'gust') return `Gusts reach ${num(r.gust)} km/h${mms(r.levels.gust)}.`;
  if (k === 'rain') return `Rain reaches the MMS ${LEVEL_MMS[r.levels.rain] ?? ''} level in ${rainModels(r)}: wettest nearby hour ${num(r.rain1h)} mm, 6 hours ${num(r.rain6h)} mm.`;
  if (k === 'sea') return 'Long swell arrives at high tide: minor swell impact.';
  return `${d.island.name} is inside the storm’s ${r.levels.storm >= 4 ? '50-knot wind radius' : 'gale radius'}.`;
}

function impactMeter(d: IslandData): HTMLElement {
  const lv = d.impact.maxLevel;
  const info = el('button', { class: 'info', 'aria-label': 'What the impact level means' }, infoIcon());
  info.addEventListener('click', () => impactSheet(d));
  return el(
    'div',
    { class: 'impact' },
    el('div', { class: 'impact-top' }, el('div', { class: 'segs', 'aria-hidden': 'true' }, ...[1, 2, 3, 4].map((k) => el('span', { class: k <= lv ? `seg lv${lv}` : 'seg' }))), el('span', { class: `impact-title lvtext${lv}` }, `Impact level ${lv} · ${LEVEL_NAMES[lv]}`), info),
    el('p', { class: 'impact-body' }, el('strong', {}, `${LEVEL_MEANING[lv]}.`), ' ', impactDetail(d)),
    rainLine(d),
    el('p', { class: 'sub' }, 'Set with the MMS alert criteria, the same numbers MMS uses for its alerts. Names from CAP, wind effects from the WMO Beaufort scale.'),
  );
}

/** What the rain means on the ground, in one line; only when rain is a factor. */
function rainLine(d: IslandData): HTMLElement | null {
  const o = d.rain?.outlook;
  if (!d.rain || !o) return null;
  const what = o.highTide
    ? `${o.kind === 'burst' ? 'Rain' : 'Long steady rain'} at high tide, flooding more likely`
    : o.kind === 'burst'
      ? 'Short heavy downpours, streets may flood quickly'
      : 'Long steady rain, drains fill';
  const p = d.rain.past;
  // 50 mm in 3 days: the owner's cut-off for "already wet", not an MMS number.
  // Where the number comes from: a gauge farther than 15 km is not used, so then it is the models'.
  const src = p.gauge ? `MMS gauge at ${p.gauge.name}${p.gauge.km >= 1 ? `, ${p.gauge.km} km away` : ''}` : 'models’ estimate, no MMS gauge within 15 km';
  const wet = p.mm72 >= 50 ? `; ground already wet: ${Math.round(p.mm72)} mm since ${dayShort(p.since)} (${src})` : '';
  return el('p', { class: 'rain-prep' }, `${what}${wet}.`);
}

type TagKind = 'worse' | 'better' | 'later' | 'cat' | 'alert';
function tag(kind: TagKind, text: string, cls = ''): HTMLElement {
  const clock = s('svg', { width: 10, height: 10, viewBox: '0 0 10 10', 'aria-hidden': 'true' }, s('circle', { cx: 5, cy: 5, r: 4.2, class: 'cur-stroke' }), s('path', { d: 'M5 2.6 V5 L6.6 6', class: 'cur-stroke' }));
  return el('span', { class: `tag tag-${kind} ${cls}` }, kind === 'later' ? clock : null, text);
}

/** Sentences on what changed since the earlier forecast: facts only, never causes. */
function changeSentences(d: IslandData): string[] {
  const a = d.issues[0];
  const b = d.issues[1];
  const out: string[] = [];
  const st = nearestStorm(d);
  if (st) {
    const ch = [...st.categoryChanges].reverse().find((c) => c.kind === 'observed' && (!b || c.t > b.asOf));
    if (ch) out.push(`${st.agency} ${categoryUp(st, ch.from, ch.to) ? 'upgraded' : 'downgraded'} ${stormName(st)} to ${ch.to} at ${when(ch.t)}.`);
  }
  if (a && b) {
    const sh = a.worstStart && b.worstStart ? Math.round((a.worstStart - b.worstStart) / H) : 0;
    if (sh) out.push(`The worst at ${d.island.name} now starts about ${Math.abs(sh)} hours ${sh > 0 ? 'later' : 'earlier'}.`);
    if (a.maxLevel !== b.maxLevel) out.push(`Impact level ${a.maxLevel > b.maxLevel ? 'rose' : 'fell'} from ${b.maxLevel} to ${a.maxLevel}.`);
  }
  return out;
}

function categoryUp(st: StormView, from: string, to: string): boolean {
  const i = (n: string) => st.scale.findIndex((c) => c.name === n);
  return i(to) > i(from);
}

function updateCard(d: IslandData): HTMLElement {
  const a = d.issues[0];
  const b = d.issues[1];
  const st = nearestStorm(d);
  const rows: [string, string, HTMLElement | null][] = [];
  if (st) {
    const ch = [...st.categoryChanges].reverse().find((c) => c.kind === 'observed' && (!b || c.t > b.asOf));
    rows.push(['Storm', `${st.now.category?.name ?? '–'}${st.now.windKmh ? `, ${st.now.windKmh} km/h` : ''}`, ch ? tag('cat', `${categoryUp(st, ch.from, ch.to) ? '↑' : '↓'} was ${ch.from}`, catClass(st.agency, ch.toCode)) : null]);
  }
  const w = d.impact.worst;
  if (w) {
    const sh = a?.worstStart && b?.worstStart ? Math.round((a.worstStart - b.worstStart) / H) : 0;
    rows.push([`Worst at ${d.island.name}`, window_(w), sh ? tag('later', `${Math.abs(sh)} h ${sh > 0 ? 'later' : 'earlier'}`) : null]);
  }
  if (a?.peakWind) {
    const dv = b?.peakWind ? Math.round(a.peakWind.v - b.peakWind.v) : 0;
    const g = d.blend.gust.median[d.times.indexOf(a.peakWind.t)];
    rows.push(['Peak wind', `${Math.round(a.peakWind.v)} km/h${g ? `, gusts ${Math.round(g)}` : ''}`, dv ? tag(dv > 0 ? 'worse' : 'better', `${dv > 0 ? '↑' : '↓'} ${Math.abs(dv)} km/h`) : null]);
  }
  if (a && a.rain24Peak !== null) {
    const dr = b?.rain24Peak != null ? a.rain24Peak - b.rain24Peak : 0;
    rows.push(['24 h rain', `${a.rain24Peak} mm`, dr && b ? tag(dr > 0 ? 'worse' : 'better', `${dr > 0 ? '↑' : '↓'} ${Math.abs(dr)} mm since ${when(b.asOf)}`) : null]);
  }
  const al = d.topAlert;
  const prev = d.prevAlert;
  let alTag: HTMLElement | null = null;
  if (b && (al?.level ?? null) !== prev) {
    const up = (al ? MMS_RANK[al.level] : 0) > (prev ? MMS_RANK[prev] : 0);
    alTag = al ? tag('alert', `${up ? '↑' : '↓'} was ${prev ?? 'none'}`, `alert-${al.level}`) : tag('better', `↓ was ${prev}`);
  }
  rows.push(['MMS alert', al ? `${cap(al.level)}${al.expires ? `, to ${when(al.expires)}` : ''}` : 'None in force', alTag]);
  const said = changeSentences(d);
  const body = said.join(' ') || (b ? `No important change since the ${when(b.asOf)} forecast.` : 'This is the first forecast held for this island, so there is nothing to compare yet.');
  return el(
    'section',
    { class: 'card update', 'aria-label': 'Forecast update' },
    el('div', { class: 'card-head' }, el('h2', {}, st ? `Cyclone ${stormName(st)} update` : 'Forecast update'), b ? el('span', { class: 'sub' }, `what changed since ${when(b.asOf)}`) : null),
    el('p', { class: 'body' }, body),
    el('div', { class: 'upd-rows' }, ...rows.map(([lab, val, t]) => el('div', { class: 'upd-row' }, el('span', { class: 'lab' }, lab), el('span', { class: 'val' }, el('strong', {}, val), t)))),
    el('p', { class: 'foot' }, 'MMS closest approach and peak wind: ', el('span', { class: 'pending' }, 'not read by this app yet')),
  );
}

function stormRows(d: IslandData): HTMLElement[] {
  return [...d.storms]
    .sort((a, b) => (a.closest?.km ?? 1e9) - (b.closest?.km ?? 1e9))
    .map((st) => {
      const line = (lab: string, code: string | null | undefined, val: string, sub: string) =>
        el('div', { class: 'storm-line' }, el('span', { class: `cat-chip ${catClass(st.agency, code)}` }), el('div', {}, el('div', { class: 'cap' }, lab), el('div', { class: 'val' }, val, ' ', el('span', { class: 'sub' }, sub))));
      const c = st.closest;
      const pos = st.track ?? { agency: st.agency, baseTime: st.advisory.baseTime };
      const info = el('button', { class: 'info', 'aria-label': 'Storm categories' }, infoIcon());
      info.addEventListener('click', categorySheet);
      return el(
        'div',
        { class: 'storm-row' },
        el(
          'div',
          { class: 'grow' },
          el('p', { class: 'label' }, `Cyclone ${stormName(st)}`),
          line(`Now · ${pos.agency} position, ${when(pos.baseTime)} · ${st.now.distanceKm} km ${st.now.bearingFromPlace}`, st.now.category?.code, st.now.category?.name ?? '–', st.now.windKmh ? `${st.now.windKmh} km/h` : ''),
          c && c.t > pos.baseTime + 3 * H ? line(`At closest approach · ${when(c.t)}, ${c.km} km ${c.direction}`, c.category?.code, c.category?.name ?? '–', c.windKmh ? `${c.windKmh} km/h` : '') : null,
          el(
            'p',
            { class: 'sub' },
            `${st.motion ? `Moving ${st.motion.toward} at ${st.motion.kmh} km/h. ` : ''}${
              pos.agency !== st.agency ? `Position from ${pos.agency}’s newer warning; category and wind are ${st.agency}’s (${st.windAvgMin}-minute winds, bulletin ${when(st.advisory.baseTime)}).` : `${st.agency} uses ${st.windAvgMin}-minute winds.`
            }`,
          ),
        ),
        info,
      );
    });
}

function figures(d: IslandData): HTMLElement {
  const b = d.blend;
  const from = Math.max(0, d.times.findIndex((t) => t >= d.generatedAt - H));
  const win = (a: (number | null)[], thr: number) => {
    const i = a.findIndex((v, k) => k >= from && v !== null && v >= thr);
    if (i < 0) return null;
    let j = i;
    while (j + 1 < a.length && (a[j + 1] ?? 0) >= thr) j++;
    return { a: d.times[i]!, b: d.times[j]! + H, end: j + 1 >= a.length };
  };
  const pk = (a: (number | null)[]) => {
    let k = -1;
    for (let i = from; i < a.length; i++) if (a[i] !== null && (k < 0 || a[i]! > a[k]!)) k = i;
    return k;
  };
  const cells: [string, string, string, boolean][] = [];
  const gale = win(b.wind.median, 63);
  cells.push(['Gale-force wind', gale ? when(gale.a) : 'Not forecast', gale ? `≥ 63 km/h until ${gale.end ? 'beyond this forecast' : when(gale.b)}` : `chance peaks at ${Math.round(100 * (max(b.wind.chance63.slice(from)) ?? 0))}%`, !!gale]);
  const pw = pk(b.wind.median);
  cells.push(['Peak wind', pw >= 0 ? `${num(b.wind.median[pw])} km/h` : '–', pw >= 0 ? `gusts ${num(b.gust.median[pw])} · ${when(d.times[pw]!)}` : '', pw >= 0 && (b.wind.median[pw] ?? 0) >= 50]);
  // Heavy rain = an MMS rain level reached by 1 in 3 models (same rule as the impact level).
  const heavy = d.rain ? win(d.rain.level, 1) : null;
  const r24 = max(b.rain.rolling24.slice(from));
  const w6 = d.rain ? max(d.rain.wet6h.slice(from)) : null;
  cells.push(['Heavy rain', heavy ? `${when(heavy.a)}–${hhmm(heavy.b)}` : 'Not forecast', `up to ${num(w6)} mm in 6 h · ${num(r24)} mm in 24 h`, !!heavy]);
  const swell = win(b.swellFlood, 1);
  const sp = pk(b.waves.swellH);
  cells.push(['Swell at high tide', swell ? when(swell.a) : 'Not forecast', sp >= 0 ? `swell up to ${num(b.waves.swellH[sp], 1)} m, ${num(b.waves.swellT[sp])} s` : 'no wave forecast', !!swell]);
  const boats = win(b.boats, 1);
  cells.push(['Unsafe for boats', boats ? when(boats.a) : 'Not forecast', boats ? (boats.end ? 'no end in this forecast' : `until ${when(boats.b)}`) : 'wind under 40 km/h, waves under 2.5 m', !!boats]);
  const pt = d.pressureTrend;
  cells.push(['Pressure', pt ? `${num(pt.now)} hPa` : '–', pt ? `${pt.change3h < 0 ? 'falling' : pt.change3h > 0 ? 'rising' : 'steady'} ${num(Math.abs(pt.change3h), 1)} hPa in 3 h` : 'no nearby measurement', !!pt && pt.change3h <= -3]);
  const spread = pw >= 0 ? (b.wind.p90[pw] ?? 0) - (b.wind.p10[pw] ?? 0) : 0;
  cells.push(['Certainty', pw >= 0 ? (spread < 15 ? 'High' : spread < 30 ? 'Medium' : 'Low') : '–', pw >= 0 ? `models differ by ${num(spread)} km/h at the peak` : '', false]);
  const m = d.measured;
  const last = m?.wind[m.wind.length - 1];
  cells.push(['Wind now', last ? `${num(last.v)} km/h` : '–', last && m ? `measured at ${(m.name ?? m.station).split(',')[0]}, ${hhmm(last.t)}` : 'no airport within 60 km', false]);
  return el(
    'div',
    { class: 'figures' },
    ...cells.map(([lab, val, sub, hz]) => el('div', { class: 'fig' }, el('span', { class: 'cap' }, hz ? el('span', { class: 'dot-exc' }) : null, lab), el('span', { class: 'val' }, val), el('span', { class: 'sub' }, sub))),
  );
}

// ------------------------------------------------------------------ MMS: measured sea level, island and regional forecasts
/** MMS's own figures beside ours, never mixed into the blend or the levels. Quoted, not interpreted. */
function mmsSection(d: IslandData): HTMLElement | null {
  const m = d.mms;
  if (!m) return null;
  const sl = m.seaLevel;
  let seaText = '';
  if (sl?.stale) seaText = `Sea level at ${sl.name}: no reading since ${sl.t ? when(sl.t) : 'the gauge was last seen'}.`;
  else if (sl && sl.t && sl.residual !== null)
    seaText = `Sea level at ${sl.name}: ${sl.residual >= 0 ? `+${sl.residual.toFixed(2)} m above` : `${Math.abs(sl.residual).toFixed(2)} m below`} the predicted tide (measured ${hhmm(sl.t)}).`;
  else if (sl && sl.t && sl.level !== null) seaText = `Sea level at ${sl.name}: ${sl.level.toFixed(2)} m about mean sea level (measured ${hhmm(sl.t)}); MMS gave no predicted tide to compare.`;
  const sea = sl
    ? [
        el('h3', {}, 'Measured sea level'),
        el('p', { class: sl.stale ? 'mms-sea mms-stale' : 'mms-sea' }, seaText, sl.nextHigh ? ` Next high tide ${when(sl.nextHigh.t)}, ${sl.nextHigh.level.toFixed(2)} m above mean sea level.` : ''),
        el('p', { class: 'sub' }, `MMS tide gauge ${sl.km} km away. Above the predicted tide is surge actually measured; it says nothing about waves breaking over the reef.`),
      ]
    : [];
  const fc = m.forecast;
  const dir = (deg: number | null) => (deg === null ? '' : ` ${COMPASS[Math.round(deg / 22.5) % 16] ?? ''}`);
  const fcBlock = fc
    ? [
        el('h3', {}, `MMS forecast for ${fc.label}`),
        el('p', { class: 'sub' }, `${fc.model === 'mms-corrected' ? 'MMS model, bias-corrected' : 'MMS model'}, run ${when(fc.runTime)}. Shown beside our blend, not part of it. MMS gives no gusts.`),
        fc.steps.length
          ? el(
              'table',
              { class: 'mms-fc' },
              el('thead', {}, el('tr', {}, el('th', {}, 'Maldives time'), el('th', { class: 'num' }, 'Rain'), el('th', { class: 'num' }, 'Chance'), el('th', { class: 'num' }, 'Wind'))),
              el(
                'tbody',
                {},
                ...fc.steps.map((s) =>
                  el(
                    'tr',
                    {},
                    el('td', {}, `${when(s.t)}–${hhmm(s.t + s.hours * H)}`),
                    el('td', { class: 'num' }, `${num(s.rainMm, 1)} mm`),
                    el('td', { class: 'num' }, s.chance === null ? '–' : `${s.chance}%`),
                    el('td', { class: 'num' }, `${num(s.windKmh)} km/h${dir(s.dirDeg)}`),
                  ),
                ),
              ),
            )
          : el('p', { class: 'sub' }, 'The latest MMS run held here has ended.'),
      ]
    : [el('h3', {}, 'MMS island forecast'), el('p', { class: 'sub' }, m.forecastWhyNot ?? '')];
  const r = m.regional;
  const words: [string, keyof NonNullable<typeof r>['en']][] = [['Weather', 'weather'], ['Wind', 'wind'], ['Sea', 'sea'], ['Waves', 'wave_height'], ['Advisory', 'advisory']];
  const regional = r
    ? [
        el('h3', {}, `MMS forecast for the ${r.region} area, until ${when(r.validTo)}`),
        r.validTo < Date.now() / 1000 ? el('p', { class: 'mms-stale' }, 'This forecast has expired and MMS has not published a newer one.') : null,
        el('dl', { class: 'mms-text' }, ...words.flatMap(([lab, k]) => [el('dt', {}, lab), el('dd', {}, r.en[k])])),
        el('p', { class: 'sub' }, `As MMS wrote it, for ${when(r.validFrom)} to ${when(r.validTo)}; nearest of MMS’s regional forecasts${r.km >= 5 ? `, ${r.km} km away` : ''}.`),
      ]
    : [];
  return el('section', { class: 'mms-sec', 'aria-label': 'From the Maldives Meteorological Service' }, ...sea, ...fcBlock, ...regional);
}

function readout(d: IslandData, i: number): HTMLElement {
  const b = d.blend;
  const cell = (lab: string, v: string, u: string, hot: boolean) => el('div', { class: 'ro' }, el('span', { class: 'cap' }, lab), el('span', { class: hot ? 'val hot' : 'val' }, v, el('span', { class: 'unit' }, u)));
  const w = b.wind.median[i] ?? null;
  const r = b.rain.median[i] ?? null;
  const t = d.times[i]!;
  return el(
    'div',
    { class: 'readout' },
    el('span', { class: 'when' }, `${dayLong(t)} ${hhmm(t)}`, el('span', { class: 'sub' }, ' · drag to scrub')),
    el(
      'div',
      { class: 'row' },
      cell('Wind', num(w), 'km/h', (w ?? 0) >= 50),
      cell('Gust', num(b.gust.median[i]), 'km/h', false),
      cell('Rain', num(r, 1), 'mm/h', (r ?? 0) >= 10),
      cell('24 h', num(b.rain.rolling24[i]), 'mm', false),
      cell('Wind sea', num(b.waves.windSeaH[i], 1), 'm', false),
    ),
  );
}

/** "Yesterday, today and the next 5 days" for the island graph, which starts at midnight the day before. */
function chartTitle(d: IslandData): string {
  const days = Math.round((d.times[d.times.length - 1]! - d.generatedAt) / 86400);
  return `Yesterday, today and the next ${days} days`;
}

function chartBlock(d: IslandData, layer: 'decision' | 'analysis', scores?: Score[], title?: string): HTMLElement {
  const holder = el('div', { class: 'chart-holder' });
  const ro = el('div');
  const nowI = Math.min(d.times.length - 1, Math.max(0, Math.round((d.generatedAt - d.times[0]!) / H)));
  ro.replaceChildren(readout(d, nowI));
  let lastW = 0;
  const draw = () => {
    const w = Math.round(holder.clientWidth);
    if (w < 240 || w === lastW) return;
    lastW = w;
    const ch = new Chart(d, { width: w, layer, allSources: prefs.allSources, compare: 1, scores, onScrub: (i) => ro.replaceChildren(readout(d, i)) });
    holder.replaceChildren(ch.build().svg);
  };
  onResize(holder, draw);
  const seg = el('div', { class: 'segmented', role: 'group', 'aria-label': 'Sources shown' });
  for (const [lab, all] of [['Trusted blend', false], ['All sources', true]] as const) {
    const b = el('button', { 'aria-pressed': prefs.allSources === all ? 'true' : 'false' }, lab);
    b.addEventListener('click', () => {
      prefs.allSources = all;
      for (const x of seg.children) x.setAttribute('aria-pressed', x === b ? 'true' : 'false');
      lastW = 0;
      draw();
    });
    seg.append(b);
  }
  return el(
    'section',
    { class: `chart-section ${layer}` },
    title ? el('div', { class: 'card-head' }, el('h2', {}, title), el('span', { class: 'sub' }, 'Maldives time')) : null,
    layer === 'decision' ? seg : null,
    layer === 'decision' ? ro : null,
    holder,
  );
}

const FOOTNOTES = [
  'Shading marks hours that cross a threshold: wind 50 km/h or more; rain at an MMS level, when at least 1 in 3 models reach 50 mm in 1 h or 80 mm in 6 h within 3 hours, here or in a neighbouring grid cell. No shading does not mean no hazard.',
  'Wind is a 10-minute mean at 10 m from the blend of the trusted forecast models; storm categories use the agency’s own averaging at the storm centre.',
  'Sea level is the wave model’s tide and surge plus wave setup on the reef, estimated as 0.15 × wave height; surf beat is not included. Flood lines for each island are not set yet, so sea raises an island to level 1 at most (long swell at high tide).',
];
const notes = () => el('div', { class: 'notes' }, ...FOOTNOTES.map((t) => el('p', {}, t)));

const analysisLink = (d: IslandData) =>
  el('a', { class: 'link-row', href: `/analysis/${d.island.id}`, 'data-nav': true }, el('span', {}, el('span', { class: 'title' }, 'Why it changed and how sure we are'), el('span', { class: 'sub' }, 'Storm strength, distance and speed, rain totals, waves, model scores')), chevron());

function analysisHead(d: IslandData): string {
  return changeSentences(d)[0] ?? `${d.island.name}: every forecast since the storm formed.`;
}

// ------------------------------------------------------------------ sheets
function sheet(label: string, ...children: (HTMLElement | null)[]) {
  const done = el('button', { class: 'close' }, 'Done');
  const dlg = el('dialog', { class: 'sheet', 'aria-label': label }, el('div', { class: 'sheet-head' }, el('h1', {}, label), done), ...children);
  done.addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

// Criteria text from MMS's alert table (as published by MMS and NDMA); kept in step with server calc/levels.ts.
const CRITERIA: [string, string, string][] = [
  ['Under 31 km/h', 'Under 50 mm in 1 h and 80 mm in 6 h', 'Below the flood line'],
  ['31–39 km/h over 3 h (19–24 mph), gusts 80. Small trees sway', '50 mm in 1 h or 80 mm in 6 h', 'Minor swell impact: long swell at high tide'],
  ['40–48 km/h over 3 h (25–30 mph), gusts 89. Large branches move', '70 mm in 1 h or 100 mm in 6 h', 'Within 0.2 m of the flood line (not used until flood lines are set)'],
  ['55–64 km/h over 3 h (34–40 mph), gusts 101. Gale: branches break, walking is hard', '90 mm in 1 h or 120 mm in 6 h', 'Reaches the flood line (not used until flood lines are set)'],
  ['Over 64 km/h over 3 h (40 mph), gusts 113. Roof damage; trees uprooted from 89 km/h', '180 mm in 6 h', '0.3 m or more over the flood line (not used until flood lines are set)'],
];

function reasonText(name: string, r: LevelReason): string {
  const lv = r.level;
  const main = r.by[0];
  if (!main) return `${name} has no threshold exceeded in the current forecast.`;
  const range = main !== 'storm' && LEVEL_MMS[lv] ? `, inside the MMS ${LEVEL_MMS[lv]} range` : '';
  const lower = (['wind', 'gust', 'rain', 'sea'] as const)
    .filter((k) => !r.by.includes(k) && r.levels[k] > 0 && r.levels[k] < lv)
    .map((k) => `${cap(hazardPhrase(k, r))}: only ${LEVEL_MMS[r.levels[k]]}`);
  return `${name} is ${LEVEL_NAMES[lv]} (${lv}) because ${hazardPhrase(main, r)} on ${dayPart(r.t)}${range}.${lower.length ? ` ${lower.join('. ')}. The worst hazard sets the level.` : ''}`;
}

function impactSheet(d?: IslandData) {
  const lab = (t: string) => el('span', { class: 'crit-lab' }, t);
  const rows = CRITERIA.map(([wind, rain, sea], lv) =>
    el(
      'div',
      { class: 'lv-row' },
      el('span', { class: `impact-chip lv${lv} big` }, String(lv)),
      el(
        'div',
        { class: 'lv-text' },
        el('span', { class: 'lv-name' }, LEVEL_NAMES[lv], LEVEL_MMS[lv] ? alertBadge(LEVEL_MMS[lv], `MMS ${LEVEL_MMS[lv]}`) : null),
        el('span', { class: 'lv-mean' }, LEVEL_MEANING[lv]),
        el('span', {}, lab('WIND'), ' ', wind),
        el('span', {}, lab('RAIN'), ' ', rain),
        el('span', {}, lab('SEA'), ' ', sea),
      ),
    ),
  );
  sheet(
    'How impact levels are set',
    el('p', { class: 'lead' }, 'Each level is a standard threat level, set by the worst of wind, rain and sea at ', el('strong', {}, 'your island'), '. It is not the storm’s category.'),
    el('div', { class: 'lv-rows' }, ...rows),
    d?.impact.reason ? el('div', { class: 'reason' }, reasonText(d.island.name, d.impact.reason)) : null,
    el(
      'p',
      { class: 'sources' },
      el('strong', {}, 'Sources. '),
      'Wind and rain: MMS alert criteria for tropical disturbances (white, yellow, orange, red), as published by MMS and NDMA. Names and meanings: Common Alerting Protocol (CAP 1.2), which MMS uses. Wind effects: Beaufort scale, WMO. Sea: MMS counts how many islands swell reaches; for one island the app needs its flood line, which still has to be set with NDMA and the island council. Inside the storm’s gale radius counts as at least Severe, inside its 50-knot radius as Extreme, because models at this resolution under-forecast winds near a cyclone’s core.',
    ),
  );
}

function categorySheet() {
  const table = (title: string, avg: string, rows: [string, string][]) =>
    el('section', {}, el('h3', {}, title), el('p', { class: 'sub' }, avg), el('table', {}, el('tbody', {}, ...rows.map(([a, b]) => el('tr', {}, el('td', {}, a), el('td', { class: 'num' }, b))))));
  sheet(
    'Storm categories',
    el('p', {}, 'Storm category describes the strongest wind at the storm’s centre, on the scale of the agency that issued it. Impact level describes what your island gets, and is the one to act on.'),
    table('IMD (RSMC New Delhi), North Indian Ocean', '3-minute average wind at the centre', [
      ['Depression', '31–49 km/h'], ['Deep Depression', '50–61 km/h'], ['Cyclonic Storm', '62–88 km/h'], ['Severe Cyclonic Storm', '89–117 km/h'],
      ['Very Severe Cyclonic Storm', '118–166 km/h'], ['Extremely Severe Cyclonic Storm', '167–221 km/h'], ['Super Cyclonic Storm', '222 km/h or more'],
    ]),
    table('Météo-France La Réunion, South-West Indian Ocean', '10-minute average wind at the centre', [
      ['Tropical Depression', '52–61 km/h'], ['Moderate Tropical Storm', '63–87 km/h'], ['Severe Tropical Storm', '89–117 km/h'],
      ['Tropical Cyclone', '118–165 km/h'], ['Intense Tropical Cyclone', '167–213 km/h'], ['Very Intense Tropical Cyclone', '215 km/h or more'],
    ]),
    table('JTWC (US Navy), both basins', '1-minute average wind, which reads higher than 3- or 10-minute averages', [
      ['Tropical Depression', 'up to 61 km/h'], ['Tropical Storm', '63–117 km/h'], ['Category 1–5', '119 km/h or more (Saffir-Simpson)'],
    ]),
    el('p', { class: 'sub' }, 'Categories are never converted between agencies. Rapid strengthening means the centre wind rose by 55 km/h (30 knots) or more within 24 hours.'),
  );
}

// ------------------------------------------------------------------ all-islands sections
const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const WORD: Record<string, string> = { N: 'north', S: 'south', E: 'east', W: 'west' };
/** "west-southwest" from one point towards another. */
function towards(a: { lat: number; lon: number }, b: { lat: number; lon: number }): string {
  const r = Math.PI / 180;
  const y = Math.sin((b.lon - a.lon) * r) * Math.cos(b.lat * r);
  const x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lon - a.lon) * r);
  return compass(Math.atan2(y, x) / r);
}

/** A bearing in degrees as a direction word ("west-southwest"). */
function compass(deg: number): string {
  const c = COMPASS[Math.round(((deg + 360) % 360) / 22.5) % 16]!;
  const w = [...c].map((k) => WORD[k] ?? k);
  return w.length === 3 ? `${w[0]}-${w[1]}${w[2]}` : w.join('');
}

/** Where the storm's forecast track comes closest to any island, hour by hour. */
function closestPass(st: MapStorm, isl: IslandSummary[]) {
  let best: { t: number; km: number; island: string } | null = null;
  for (let j = 1; j < st.track.length; j++) {
    const a = st.track[j - 1]!;
    const b = st.track[j]!;
    for (let t = a.t; t < b.t; t += H) {
      const f = (t - a.t) / (b.t - a.t);
      const p = { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f };
      for (const r of isl) {
        const km = kmBetween(p, r);
        if (!best || km < best.km) best = { t, km, island: r.name };
      }
    }
  }
  return best;
}

/** The storm in brief: what it is now, a short timeline of its categories, and how categories work. */
function cycloneSection(h: Home): HTMLElement | null {
  const st = mainStorm(h.storms);
  const now = st?.track[0];
  if (!st || !now) return null;
  const name = stormName(st);
  // Categories are IMD's whenever it has a forecast for this storm (the official centre for the Maldives),
  // even while JTWC's newer warning leads the map; positions and timing still follow the newest track.
  const strongest = st.track.reduce((m, p) => ((p.windKmh ?? 0) > (m.windKmh ?? 0) ? p : m), now);
  const ov =
    st.agency !== 'IMD' && st.imd
      ? { agency: 'IMD', scale: st.imd.scale, stages: st.imd.stages, now: st.imd.now ?? undefined, peak: st.imd.peak ?? undefined, advisory: st.imd.advisory }
      : { agency: st.agency, scale: st.scale, stages: st.stages, now, peak: strongest, advisory: st.advisory };
  const split = ov.agency !== st.agency;
  // One scale throughout, IMD's: no US names in brackets beside it. JTWC's view has its own sentence.
  const cat = (code: string | null | undefined) => catName(ov.agency, code);
  // IMD's bulletin headline can be newer than its track: the stage it names is the current one.
  const curCode = ov.agency === 'IMD' && st.stageNow ? st.stageNow.category : (ov.now?.category ?? null);
  // When it reached that stage, if the track says; when we first saw the headline is not that time.
  const curFrom = st.stageNow ? (ov.stages.find((g) => g.code === st.stageNow?.category && !g.forecast)?.from ?? null) : null;
  // Both agencies' current strength, each on its own scale (never converted): IMD 3-minute, JTWC 1-minute.
  const imdNow = ov.agency === 'IMD' ? ov.now : undefined;
  const imdWind = imdNow?.windRangeKmh ? `${imdNow.windRangeKmh[0]}–${imdNow.windRangeKmh[1]}` : imdNow?.windKmh ? String(imdNow.windKmh) : '';
  const jn = st.agency === 'JTWC' ? { kmh: now.windKmh, category: now.category ?? '' } : st.jtwc?.now;
  const jtT = st.agency === 'JTWC' ? now.t : st.jtwc?.advisory.baseTime;
  const jtNowText = jn && jtT ? ` On JTWC’s US scale it is a ${catName('JTWC', jn.category)}${jn.kmh ? `, ${jn.kmh} km/h` : ''} (JTWC, ${hhmm(jtT)}).` : '';
  const satNow = (st.satellite?.points ?? []).filter((p) => p.windKmh !== null).slice(-1)[0];
  type Step = { t: number; agency: string | null; code: string | null; text: string; kind: 'observed' | 'now' | 'forecast' };
  const steps: Step[] = [];
  const kmh = (v: number | null) => (v ? `, ${v} km/h` : '');
  // Stages on the scale shown: IMD's official ones for the Maldives when it has issued them.
  ov.stages.forEach((g, i) => {
    const verb = i === 0 ? (g.forecast ? 'Forms as' : 'Formed as') : g.forecast ? 'Becomes' : 'Became';
    steps.push({ t: g.from, agency: ov.agency, code: g.code, text: `${verb} a ${cat(g.code)}${g.basis === 'bulletin' ? ` (IMD bulletin, by ${hhmm(g.from)})` : ''}`, kind: g.forecast ? 'forecast' : 'observed' });
  });
  // The agency's stated motion first: a re-analysed fix makes a speed worked out from positions jump.
  const last2 = st.best.filter((b) => b.t < now.t).slice(-1)[0];
  const move = st.motionNow
    ? { dir: compass(st.motionNow.bearingDeg), kmh: st.motionNow.kmh }
    : last2 && now.t > last2.t
      ? { dir: towards(last2, now), kmh: Math.round(kmBetween(last2, now) / ((now.t - last2.t) / H)) }
      : null;
  // An agency's newest position can be hours old (IMD's track page lags its bulletins): say whose and when.
  const stale = Date.now() / 1000 - now.t > 3 * H;
  const nowText = split
    ? `${st.agency}’s latest position (${hhmm(now.t)}): ${cat(curCode)}`
    : `${stale ? `${st.agency}’s latest position:` : 'Now'} ${cat(now.category)}${kmh(now.windKmh)}`;
  steps.push({ t: now.t, agency: ov.agency, code: split ? curCode : now.category, text: `${nowText}${move ? `, moving ${move.dir} at ${move.kmh} km/h` : ''}`, kind: 'now' });
  const cp = closestPass(st, h.isl);
  if (cp && cp.t > now.t) {
    const at = st.track.reduce((m, p) => (Math.abs(p.t - cp.t) < Math.abs(m.t - cp.t) ? p : m));
    steps.push({ t: cp.t, agency: st.agency, code: at.category, text: `Closest to the Maldives: ${Math.round(cp.km)} km from ${cp.island}`, kind: 'forecast' });
  }
  const end = st.track[st.track.length - 1];
  if (!split && end && end !== now && !steps.some((x) => x.t === end.t)) steps.push({ t: end.t, agency: st.agency, code: end.category, text: `End of the forecast: ${cat(end.category)}${kmh(end.windKmh)}`, kind: 'forecast' });
  steps.sort((a, b) => a.t - b.t);
  // Short by design, but past stages are facts and stay: the far end of the forecast goes first,
  // keeping the closest approach.
  while (steps.length > 10) {
    let k = steps.length - 1;
    while (k >= 0 && !(steps[k]!.kind === 'forecast' && !steps[k]!.text.startsWith('Closest'))) k--;
    if (k < 0) break;
    steps.splice(k, 1);
  }
  const others = h.storms.filter((x) => x !== st && x.track[0]).map((x) => `${stormName(x)}, ${catName(x.agency, x.track[0]!.category)}, ${Math.round(kmBetween(MALDIVES, x.track[0]!)).toLocaleString('en')} km ${towards(MALDIVES, x.track[0]!)} of the Maldives`);
  const more = el('button', { class: 'link' }, 'All category scales');
  more.addEventListener('click', categorySheet);
  const peak = ov.peak;
  // Full rows up to one category above the forecast peak; the rest fold into one "not forecast" row,
  // and the ladder grows by itself when a warning raises the peak.
  const nowIdx = ov.scale.findIndex((c) => c.code === curCode);
  const peakIdx = Math.max(nowIdx, ov.scale.findIndex((c) => c.code === peak?.category));
  const shown = ov.scale.slice(0, peakIdx + 2);
  const folded = ov.scale.slice(peakIdx + 2);
  const range = (c: { minKmh: number; maxKmh: number | null }) => (c.minKmh === 0 ? `up to ${c.maxKmh ?? 0} km/h` : c.maxKmh === null ? `${c.minKmh}+ km/h` : `${c.minKmh}–${c.maxKmh} km/h`);
  const row = (cls: string, chip: string, label: (string | HTMLElement | null)[], wind: string, danger: string) =>
    el('li', { class: cls }, el('span', { class: `lad-chip ${chip}` }), el('span', { class: 'lad-name' }, ...label), el('span', { class: 'lad-wind num' }, wind), el('span', { class: 'lad-danger' }, danger));
  const top = folded[0];
  // Only what an agency publishes: no percentages of our own making.
  const official = ov.agency === 'IMD' ? 'IMD’s official forecast' : `${ov.agency}’s forecast`;
  // The forecast peak in the agency's own words, and whether it reaches the next category up. The
  // category is the one the agency states for that point, never renamed by comparing numbers.
  const bulletin = ov.agency === 'IMD' && ov.advisory?.number.startsWith('NB') ? ` (bulletin No. ${Number(ov.advisory.number.slice(2))})` : '';
  const peakWind = peak?.windRangeKmh ? `${peak.windRangeKmh[0]}–${peak.windRangeKmh[1]} km/h` : peak?.windKmh ? `${peak.windKmh} km/h` : '';
  const above = peak ? ov.scale[ov.scale.findIndex((c) => c.code === peak.category) + 1] : undefined;
  const outlook =
    peak && peak.t > (ov.now?.t ?? now.t)
      ? `${official}${bulletin}: peak ${cat(peak.category)}${peakWind ? `, ${peakWind}` : ''}${peak.gustKmh ? ` gusting to ${peak.gustKmh} km/h` : ''}, on ${dayPart(peak.t)}.${
          above && peak.category ? ` It does not forecast a ${above.name} (${above.minKmh} km/h or more${ov.agency === 'IMD' ? ' on IMD’s 3-minute scale' : ''}).` : ''
        }`
      : '';
  const jt = ov.agency !== 'JTWC' ? st.jtwc : null;
  // JTWC rates confidence per forecast period; the lowest one is the honest summary.
  const lowest = (xs: { level: string }[] | undefined) => (xs?.length ? (['LOW', 'MEDIUM', 'HIGH'].find((l) => xs.some((x) => x.level === l)) ?? null) : null);
  const strengthConf = lowest(jt?.confidence?.intensity);
  const trackConf = lowest(jt?.confidence?.track);
  const catAt = (kmh: number) => [...ov.scale].reverse().find((c) => kmh >= c.minKmh);
  const kt2kmh = (kt: number) => Math.round(kt * 1.852);
  const jtwcBlock = jt
    ? el(
        'div',
        { class: 'jtwc' },
        el(
          'p',
          {},
          `JTWC (US Navy): peak ${jt.peakKmh ? `${jt.peakKmh} km/h` : 'not given'}${jt.category ? `, ${catName('JTWC', jt.category)} on the US scale` : ''}. Its winds are 1-minute averages, so they read higher than IMD’s 3-minute ones.`,
          strengthConf || trackConf ? ` JTWC’s confidence: ${[strengthConf && `strength ${strengthConf.toLowerCase()}`, trackConf && `track ${trackConf.toLowerCase()}`].filter(Boolean).join(', ')}.` : '',
        ),
        jt.modelPeaks?.length
          ? el(
              'p',
              { class: 'sub' },
              'Peak strength in each model, as JTWC lists them: ',
              ...jt.modelPeaks.flatMap((m, i) => {
                const lo = kt2kmh(m.kt);
                const c = catAt(lo);
                return [
                  i ? ' · ' : '',
                  el('span', { class: 'mpeak' }, el('span', { class: `lad-chip ${catClass(ov.agency, c?.code)}` }), `${m.atLeast ? 'over ' : ''}${lo}${m.ktHigh ? `–${kt2kmh(m.ktHigh)}` : ''} km/h (${MODEL_NAME[m.model] ?? m.model})`),
                ];
              }),
            )
          : null,
      )
    : null;
  const ladder = el(
    'ol',
    { class: 'ladder', 'aria-label': `${ov.agency} storm categories, strongest first` },
    el('li', { class: 'lad-head', 'aria-hidden': 'true' }, el('span'), el('span', {}, 'Category'), el('span', { class: 'lad-wind' }, 'Wind near centre'), el('span', { class: 'lad-danger' }, 'What it means')),
    top ? row('folded', catClass(ov.agency, top.code), [folded.length > 1 ? `${top.name} and above` : top.name], `${top.minKmh}+ km/h`, 'Not forecast.') : null,
    ...[...shown].reverse().map((c) => {
      const i = ov.scale.indexOf(c);
      const danger = DANGER[`${ov.agency}:${c.code}`] ?? DANGER[catClass(ov.agency, c.code)] ?? '';
      return row(
        i === nowIdx ? 'on' : '',
        catClass(ov.agency, c.code),
        [c.name, i === nowIdx ? el('span', { class: 'tl-tag now' }, 'now') : null, peak && peak.t > (ov.now?.t ?? now.t) && i === peakIdx ? el('span', { class: 'tl-tag' }, `forecast peak, ${dayPart(peak.t)}`) : null],
        range(c),
        i > peakIdx ? `Only if it strengthens more than forecast. ${danger}` : danger,
      );
    }),
  );
  return el(
    'section',
    { class: 'all-sec cyclone', 'aria-label': `Cyclone ${name}` },
    el('h2', {}, `Cyclone ${name}`),
    el(
      'p',
      { class: 'lead' },
      st.stageNow
        ? `${name} is a ${st.stageNow.name} on IMD’s scale${imdWind ? `, ${imdWind} km/h` : ''} (IMD, ${st.agency === 'IMD' ? hhmm(now.t) : curFrom !== null ? `since ${dayDate(curFrom)} ${hhmm(curFrom)}` : 'latest bulletin'}).${jtNowText}${split ? ' JTWC’s warning is newer, so the maps follow its track; categories below are IMD’s.' : st.agency !== 'IMD' ? ' JTWC’s warning is newer, so its track and forecast are used below.' : st.jtwc ? ' IMD’s bulletin is newer, so its track and forecast are used below.' : ''}`
        : `${name} is a ${cat(now.category)}${now.windKmh ? `, ${now.windKmh} km/h near its centre` : ''}${stale ? ` (${st.agency}, ${hhmm(now.t)})` : ''}.`,
      satNow ? ` Latest satellite estimate: ${satNow.windKmh} km/h at ${hhmm(satNow.t)} (CIMSS, 1-minute wind, unofficial).` : '',
      cp && cp.t > now.t ? ` Closest to the Maldives on ${dayPart(cp.t)}: ${Math.round(cp.km)} km from ${cp.island}.` : '',
    ),
    st.surge ? el('p', { class: 'surge' }, el('strong', {}, `IMD storm-surge warning${st.surge.issuedAt ? ` (${dayDate(st.surge.issuedAt)} ${hhmm(st.surge.issuedAt)})` : ''}: `), `“${st.surge.sentence}”`) : null,
    el('h3', {}, 'How strong it is, and how strong it may get'),
    outlook ? el('p', {}, outlook) : null,
    jtwcBlock,
    ladder,
    el('h3', {}, 'Timeline'),
    el(
      'ol',
      { class: 'timeline' },
      ...steps.map((x) =>
        el(
          'li',
          { class: `tl-${x.kind}` },
          el('span', { class: `tl-dot ${catClass(x.agency, x.code)}` }),
          el('span', { class: 'tl-when' }, `${dayDate(x.t)}, ${hhmm(x.t)}`),
          el('span', { class: 'tl-text' }, x.text, x.kind === 'forecast' ? el('span', { class: 'tl-tag' }, 'forecast') : null, x.kind === 'now' ? el('span', { class: 'tl-tag now' }, Date.now() / 1000 - x.t > 3 * H ? 'latest' : 'now') : null),
        ),
      ),
    ),
    others.length ? el('p', { class: 'sub' }, `Also active: ${others.join('; ')}.`) : null,
    el(
      'p',
      { class: 'sub who' },
      el('strong', {}, 'Who says what. '),
      el('strong', {}, 'IMD'),
      ' (India Meteorological Department, New Delhi) is the World Meteorological Organization’s official cyclone centre for the Maldives region; it names the storm and sets its official category. ',
      el('strong', {}, 'MMS'),
      ' (Maldives Meteorological Service) issues the alerts for the Maldives, based on IMD. ',
      el('strong', {}, 'JTWC'),
      ' (the US Navy’s Joint Typhoon Warning Center) tracks every storm and updates its warning every 6 hours, on the US scale. ',
      el('strong', {}, 'CIMSS'),
      ' (University of Wisconsin) estimates strength from satellite images every 30 minutes; unofficial.',
    ),
    el(
      'p',
      { class: 'sub explain' },
      `Categories are ${ov.agency === 'IMD' ? 'IMD’s (RSMC New Delhi, the official centre for the Maldives), on 3-minute average winds near the centre. ' : st.agency === 'JTWC' ? 'JTWC’s (US scale, 1-minute average winds near the centre), because JTWC’s warning is newer than IMD’s published track. The official scale for the Maldives is IMD’s, on 3-minute winds, which read lower. ' : `${st.agency}’s, by the wind near the centre. `}`,
      'The danger column is near the centre. What each island gets is its impact level, below. ',
      more,
    ),
  );
}

// JTWC's model codes in plain names.
const MODEL_NAME: Record<string, string> = { GDMI: 'Google DeepMind', GFS: 'GFS, US', ECMWF: 'ECMWF, Europe', 'HAFS-A': 'HAFS-A, US', HWRF: 'HWRF, US', RIPA: 'rapid-strengthening aids' };

// What the wind near the centre does: by colour band, so it reads the same on every agency's scale,
// with JTWC's Saffir-Simpson steps spelled out because they share bands.
const DANGER: Record<string, string> = {
  'JTWC:C1': 'Damaging: roofs and large branches damaged, power cuts.',
  'JTWC:C2': 'Extensive damage: many roofs off, trees uprooted, power out for days.',
  'JTWC:C3': 'Devastating: well-built houses lose roofs, power and water out for days.',
  'JTWC:C4': 'Catastrophic: many homes destroyed, most trees down.',
  'JTWC:C5': 'Catastrophic: most buildings destroyed, uninhabitable for weeks.',
  'cat-d': 'Strong wind and squally rain.',
  'cat-dd': 'Gale-force gusts, rough seas.',
  'cat-cs': 'Gales: branches down, loose roofing torn, dangerous seas for boats.',
  'cat-scs': 'Storm-force winds: roofs and trees damaged, power cuts, high waves.',
  'cat-vscs': 'Very damaging: roofs torn off, many trees down, storm surge on low coasts.',
  'cat-escs': 'Destructive: weak buildings fail, dangerous storm surge.',
  'cat-sucs': 'Catastrophic: most buildings badly damaged.',
};

const ISLAND_WORDS = {
  title: 'When each island gets its worst',
  sub: 'Islands in the order they are hit. Read across a row for one island; read down a column to see who is affected at that hour. Each row shows its worst window and the MMS alert for its atoll. Select an island to open it.',
  noun: 'island',
  empty: 'No island to show.',
};

/** The islands × time chart with its row filter; `extra` sits beside the filter. */
function matrixSection(h: Pick<Home, 'o' | 'isl' | 'mine'>, phone: boolean, words = ISLAND_WORDS, extra: HTMLElement | null = null): HTMLElement {
  const holder = el('div', { class: 'matrix-holder' });
  // Opens on the islands that matter most, so the chart stays a glance rather than 190 rows.
  const sets = {
    severe: h.isl.filter((r) => r.maxLevel >= 3 || h.mine.has(r.id)),
    changed: h.isl.filter(changedSince),
    all: h.isl.filter((r) => r.maxLevel >= 1 || h.mine.has(r.id)),
  };
  const seg = el('div', { class: 'segmented', role: 'group', 'aria-label': 'Rows shown' });
  for (const [key, lab] of [['severe', 'Severe and up'], ['changed', 'Changed'], ['all', 'All']] as const) {
    const b = el('button', { 'aria-pressed': prefs.rows === key ? 'true' : 'false' }, `${lab} (${sets[key].length})`);
    b.addEventListener('click', () => {
      prefs.rows = key;
      void show();
    });
    seg.append(b);
  }
  const rows = sets[prefs.rows];
  let lastW = 0;
  onResize(holder, () => {
    const w = Math.round(holder.clientWidth);
    if (w < 240 || w === lastW) return;
    lastW = w;
    holder.replaceChildren(matrix(h.o, rows, w, h.mine, words.empty));
  });
  const since = sinceSummary(h.isl, words.noun);
  return el(
    'section',
    { class: 'all-sec', 'aria-label': words.title },
    el('div', { class: 'sec-head' }, el('h2', {}, words.title), phone ? null : impactLegend()),
    el('p', { class: 'sub' }, words.sub),
    el('div', { class: 'since-row' }, since ? el('p', { class: 'since' }, since) : null, seg, extra),
    holder,
    matrixLegend(),
  );
}

function whereSection(h: Home, phone: boolean, resorts = false): HTMLElement {
  const st = mainStorm(h.storms);
  const times = h.o.overview.times;
  const nowI = Math.max(0, times.findIndex((t) => t >= h.o.overview.generatedAt - H / 2));
  const endI = Math.min(times.length - 1, nowI + 72);
  if (prefs.mapHour < nowI || prefs.mapHour > endI) prefs.mapHour = nowI;
  const pathHolder = el('div', { class: 'map-holder' });
  const islHolder = el('div', { class: 'map-holder' });
  const pathCredit = el('p', { class: 'map-credit' });
  const islCredit = el('p', { class: 'map-credit' });
  const drawPath = () => {
    const w = Math.round(pathHolder.clientWidth);
    if (w < 240) return;
    pathHolder.replaceChildren(stormPathMap(h.storms, h.isl, w, prefs.satellite));
    pathCredit.replaceChildren(...mapCredit(prefs.satellite));
  };
  let pathW = 0;
  onResize(pathHolder, () => {
    if (Math.round(pathHolder.clientWidth) === pathW) return;
    pathW = Math.round(pathHolder.clientWidth);
    drawPath();
  });
  const drawIsl = () => {
    const w = Math.round(islHolder.clientWidth);
    if (w < 240) return;
    islHolder.replaceChildren(islandsMap({ isl: h.isl, storms: h.storms, times, hour: prefs.mapHour, width: w, phone, mine: h.mine, sat: prefs.satellite }));
    islCredit.replaceChildren(...mapCredit(prefs.satellite));
  };
  let islW = 0;
  onResize(islHolder, () => {
    if (Math.round(islHolder.clientWidth) === islW) return;
    islW = Math.round(islHolder.clientWidth);
    drawIsl();
  });
  const at = (i: number) => (i === nowI ? `Now · ${when(times[i]!)}` : when(times[i]!));
  const label = el('label', { for: 'map-time', class: 'slider-lab' }, at(prefs.mapHour));
  const slider = el('input', { id: 'map-time', type: 'range', min: nowI, max: endI, value: prefs.mapHour, step: 1 });
  slider.addEventListener('input', () => {
    prefs.mapHour = Number(slider.value);
    label.textContent = at(prefs.mapHour);
    drawIsl();
  });
  // Off by default: the photo layer loads from EOX's tile server, which then sees the viewer's IP address.
  const base = el('div', { class: 'segmented map-base', role: 'group', 'aria-label': 'Map background' });
  for (const [sat, lab] of [[false, 'Map'], [true, 'Satellite']] as const) {
    const b = el('button', { 'aria-pressed': prefs.satellite === sat ? 'true' : 'false' }, lab);
    b.addEventListener('click', () => {
      prefs.satellite = sat;
      for (const x of base.children) x.setAttribute('aria-pressed', x === b ? 'true' : 'false');
      if (st) drawPath();
      drawIsl();
    });
    base.append(b);
  }
  const summary = stormPathSummary(h.storms);
  return el(
    'section',
    { class: 'all-sec', 'aria-label': 'Where' },
    el('div', { class: 'sec-head' }, el('h2', {}, 'Where'), base),
    st ? el('h3', {}, `${stormName(st)}’s path`) : null,
    st && summary ? el('p', { class: 'sub' }, summary) : null,
    st ? pathHolder : null,
    st ? pathCredit : null,
    st ? stormPathLegend(h.storms) : null,
    el('h3', {}, resorts ? 'Resorts & airports' : 'Islands'),
    islHolder,
    islCredit,
    el(
      'p',
      { class: 'sub' },
      resorts
        ? 'Dots and atolls show our impact level at the chosen hour for each resort and airport; unaffected ones have no dot. Each label gives the worst window and the hours until it starts; ↑ got worse and ↓ improved since the previous forecast. Select one to open it.'
        : 'Dots and atolls show our impact level at the chosen hour; unaffected islands have no dot. Each label gives the worst window and the hours until it starts; ↑ got worse and ↓ improved since the previous forecast. Ringed dots are your places. Select an island to open it.',
    ),
    el('div', { class: 'slider' }, label, slider, el('span', { class: 'sub' }, when(times[endI]!))),
  );
}

// ------------------------------------------------------------------ resorts and airports
/** All islands | Resorts & airports. */
function tabs(current: 'islands' | 'resorts'): HTMLElement {
  const tab = (key: 'islands' | 'resorts', href: string, label: string) => el('a', { href, 'data-nav': true, 'aria-current': key === current && 'page' }, label);
  return el('nav', { class: 'segmented tabs', 'aria-label': 'Islands or resorts' }, tab('islands', wide.matches ? '/' : '/all', 'All islands'), tab('resorts', '/resorts', 'Resorts & airports'));
}

const kindLabel = (r: ResortSummary) => (r.kind === 'airport' ? `Airport${r.iata ? ` ${r.iata}` : ''}` : 'Resort');

const RESORT_WORDS = {
  title: 'When each resort and airport gets its worst',
  sub: 'Resorts and airports in the order they are hit, read like the islands chart: across a row for one place, down a column for everyone affected at that hour. Select one to open it.',
  noun: 'place',
  empty: 'None to show with these filters.',
};

/** The chart with a resorts/airports filter, then every one listed by atoll. */
/** The sidebar on the resorts tab: resorts and airports worst first. */
function resortSide(r: OverviewData<ResortSummary>): SideList {
  const kinds = new Map(r.overview.islands.map((x) => [x.id, x]));
  return {
    rows: r.overview.islands,
    title: 'Resorts & airports, worst first',
    find: 'Find a resort or airport',
    placeholder: 'Resort, airport or atoll',
    noun: 'resort or airport',
    label: (x) => {
      const k = kinds.get(x.id);
      return k ? kindLabel(k) : null;
    },
  };
}

function resortSections(r: OverviewData<ResortSummary>, phone: boolean, h: Home): HTMLElement[] {
  const all = r.overview.islands;
  const rows = prefs.kind === 'all' ? all : all.filter((x) => x.kind === prefs.kind);
  const seg = el('div', { class: 'segmented', role: 'group', 'aria-label': 'Resorts or airports' });
  for (const [key, lab] of [['all', 'Both'], ['resort', 'Resorts'], ['airport', 'Airports']] as const) {
    const n = key === 'all' ? all.length : all.filter((x) => x.kind === key).length;
    const b = el('button', { 'aria-pressed': prefs.kind === key ? 'true' : 'false' }, `${lab} (${n})`);
    b.addEventListener('click', () => {
      prefs.kind = key;
      void show();
    });
    seg.append(b);
  }
  // Atolls north to south, as the chain runs; worst first within each.
  const atolls = new Map<string, ResortSummary[]>();
  for (const x of rows) atolls.set(x.atoll, [...(atolls.get(x.atoll) ?? []), x]);
  const north = (g: ResortSummary[]) => Math.max(...g.map((x) => x.lat));
  const groups = [...atolls].sort((a, b) => north(b[1]) - north(a[1]));
  return [
    matrixSection({ o: r, isl: rows, mine: new Map() }, phone, RESORT_WORDS, seg),
    // The same maps as the islands tab, with a dot and label per resort or airport (filtered as above).
    whereSection({ ...h, o: r, isl: rows, mine: new Map() }, phone, true),
    el(
      'section',
      { class: 'all-sec', 'aria-label': 'By atoll' },
      el('h2', {}, 'By atoll'),
      ...groups.map(([atoll, g]) => el('section', { class: 'side-sec' }, el('h3', {}, atoll), el('div', { class: 'list' }, ...worstFirst(g).map((x) => islandRow(x, kindLabel(x)))))),
    ),
    el(
      'p',
      { class: 'sub foot' },
      'Each resort and airport takes the forecast of the nearest island forecast point (its page gives the distance); storm distances and gale windows are worked out at its own position. Resorts come from OpenStreetMap: named hotels on islands no one else lives on. Guesthouses on inhabited islands come under their island.',
    ),
  ];
}

/** Resorts and airports: what the place is and where its forecast is read. */
function placeNote(d: IslandData): HTMLElement | null {
  const i = d.island;
  if (!i.kind || i.kind === 'island') return null;
  const codes = [i.iata, i.icao].filter(Boolean).join(' / ');
  const what = i.kind === 'airport' ? `Airport${codes ? ` ${codes}` : ''}` : 'Resort';
  const km = i.forecastKm ?? 0;
  return el('p', { class: 'sub' }, `${what} · forecast from the nearest island forecast point, ${km < 1 ? 'under 1 km' : `${num(km)} km`} away; storm distance and gale times at the ${i.kind} itself.`);
}

/** An airport's own latest report: its METAR, and rain at the MMS station on the airfield. */
function airportNow(d: IslandData): HTMLElement | null {
  const h = d.here;
  if (!h) return null;
  const m = h.metar;
  const g = h.mmsRain;
  const parts: (HTMLElement | null)[] = [];
  if (m) {
    const wind = m.wind === null ? 'Wind not reported' : m.wind === 0 ? 'Calm' : `Wind ${num(m.wind)} km/h${m.wdir !== null ? ` from the ${compass(m.wdir)}` : ''}${m.gust !== null ? `, gusts ${num(m.gust)} km/h` : ''}`;
    parts.push(
      el('p', { class: 'val' }, [wind, m.mslp !== null ? `${num(m.mslp)} hPa` : '', m.temp !== null ? `${num(m.temp)} °C` : ''].filter(Boolean).join(' · ')),
      el('p', { class: 'sub' }, `METAR ${m.station}, ${when(m.t)} (${ago(m.t)})`),
      m.raw ? el('p', { class: 'metar-raw' }, m.raw) : null,
    );
  }
  if (g) parts.push(el('p', { class: 'val' }, `Rain ${num(g.mm, 1)} mm in the hour to ${hhmm(g.t)}`), el('p', { class: 'sub' }, `MMS station ${g.name ?? g.station} (${ago(g.t)})`));
  return el(
    'section',
    { class: 'here', 'aria-label': 'Measured at the airport' },
    el('h3', {}, 'Measured at the airport'),
    ...(parts.length ? parts : [el('p', { class: 'sub' }, 'No report from this airport in our feeds: it has no METAR or MMS weather station that we receive.')]),
  );
}

// ------------------------------------------------------------------ phone screens
async function placesScreen() {
  const h = await loadHome();
  document.title = 'My places · Storm safety';
  const mine = [...h.mine.keys()].map((id) => h.isl.find((r) => r.id === id)).filter((r): r is IslandSummary => !!r);
  root.replaceChildren(
    el(
      'main',
      { class: 'page home' },
      ...topbar(null, h.o.ages, true),
      alertsRow(h.isl, h.o.mmsIssued),
      el('h1', {}, 'My places'),
      mine.length ? el('div', { class: 'list' }, ...mine.map((r) => islandRow(r, h.mine.get(r.id) ?? null))) : el('p', { class: 'empty' }, 'No places saved yet.'),
      el('a', { class: 'link-row', href: '/all', 'data-nav': true }, el('span', {}, el('span', { class: 'title' }, 'All islands'), el('span', { class: 'sub' }, 'When each island gets its worst, and where the storm goes')), chevron()),
      el('a', { class: 'link-row', href: '/resorts', 'data-nav': true }, el('span', {}, el('span', { class: 'title' }, 'Resorts & airports'), el('span', { class: 'sub' }, 'The same for every resort and airport')), chevron()),
      themeRow(),
    ),
  );
}

async function allScreen() {
  const h = await loadHome();
  document.title = 'All islands · Storm safety';
  const lists = islandLists(h);
  root.replaceChildren(
    el(
      'main',
      { class: 'page all' },
      ...topbar({ href: '/', label: 'My places' }, h.o.ages, false),
      alertsRow(h.isl, h.o.mmsIssued),
      tabs('islands'),
      el('div', { class: 'heading' }, el('p', { class: 'eyebrow' }, `All islands · next ${Math.round((h.o.overview.times[h.o.overview.times.length - 1]! - h.o.overview.generatedAt) / 86400)} days`), el('h1', {}, allIslandsAnswer(h.isl))),
      cycloneSection(h),
      impactLegend(),
      matrixSection(h, true),
      whereSection(h, true),
      ...lists.filter((x) => !x.classList.contains('side-sec') || x.querySelector('h2')?.textContent !== 'My places'),
      el('p', { class: 'sub foot' }, 'Impact level is what each island will get, not the storm category. Islands without a level have no threshold exceeded in the current forecast.'),
    ),
  );
}

async function resortsScreen() {
  const [h, r] = await Promise.all([loadHome(), loadResorts()]);
  version = r.version;
  document.title = 'Resorts & airports · Storm safety';
  const rows = r.overview.islands;
  root.replaceChildren(
    el(
      'main',
      { class: 'page all' },
      ...topbar({ href: '/', label: 'My places' }, r.ages, false),
      alertsRow(rows, r.mmsIssued),
      tabs('resorts'),
      el('div', { class: 'heading' }, el('p', { class: 'eyebrow' }, 'Resorts & airports'), el('h1', {}, allIslandsAnswer(rows, 'resort or airport'))),
      impactLegend(),
      ...resortSections(r, true, h),
    ),
  );
}

async function islandScreen(id: string) {
  const d = await islandData(id, 'today');
  version = d.version;
  document.title = `${d.island.name} · Storm safety`;
  root.replaceChildren(
    el(
      'main',
      { class: 'page island' },
      ...topbar(isResort(d) ? { href: '/resorts', label: 'Resorts & airports' } : { href: '/', label: 'My places' }, d.ages, true),
      mmsLine(d),
      heading(d, ''),
      placeNote(d),
      impactMeter(d),
      airportNow(d),
      updateCard(d),
      chartBlock(d, 'decision', undefined, chartTitle(d)),
      analysisLink(d),
      el('h2', { class: 'details-h' }, 'Details'),
      ...stormRows(d),
      figures(d),
      mmsSection(d),
      notes(),
    ),
  );
}

async function analysisScreen(id: string) {
  const [d, sc] = await Promise.all([islandData(id, 'storm'), api<{ scores: Score[] }>('/api/scores')]);
  version = d.version;
  document.title = `${d.island.name} analysis · Storm safety`;
  root.replaceChildren(
    el(
      'main',
      { class: 'page analysis' },
      ...topbar({ href: `/island/${d.island.id}`, label: d.island.name }, d.ages, false),
      el('div', { class: 'heading' }, el('p', { class: 'eyebrow' }, `${d.island.name} · analysis`), el('h1', {}, analysisHead(d))),
      el('p', { class: 'lead' }, 'Below: how the storm has moved and changed since it formed, and how often each model has been right. Wind, rain and sea are on the island page. This app shows what changed; it does not split a change into causes, which would need re-running the models.'),
      chartBlock(d, 'analysis', sc.scores),
      notes(),
    ),
  );
}

// ------------------------------------------------------------------ desktop pages
function deskPage(h: Home, current: string | undefined, main: (HTMLElement | null)[], side?: SideList) {
  const st = mainStorm(h.storms);
  const t = newest(h.o.ages);
  const header = el(
    'header',
    { class: 'desk-head' },
    el('div', { class: 'desk-title' }, el('a', { href: '/', 'data-nav': true, class: 'brand-big' }, st ? `Cyclone ${stormName(st)} · Maldives` : 'Maldives storm safety'), el('span', { class: 'sub' }, `${t ? `Updated ${hhmm(t)} · ${ago(t)}` : 'Waiting for first data'} · Maldives time`)),
    alertsRow(h.isl, h.o.mmsIssued),
  );
  root.replaceChildren(
    el('div', { class: 'desk' }, staleBanner(h.o.ages), header, el('div', { class: 'desk-body' }, el('aside', { class: 'side', 'aria-label': side ? 'Resorts and airports' : 'Islands' }, ...islandLists(h, current, side), themeRow()), el('main', { class: 'desk-main' }, ...main))),
  );
}

async function deskAll() {
  const h = await loadHome();
  document.title = 'All islands · Storm safety';
  deskPage(h, undefined, [tabs('islands'), cycloneSection(h), matrixSection(h, false), whereSection(h, false)]);
}

async function deskResorts() {
  const [h, r] = await Promise.all([loadHome(), loadResorts()]);
  document.title = 'Resorts & airports · Storm safety';
  deskPage(h, undefined, [tabs('resorts'), el('div', { class: 'heading' }, el('h1', {}, allIslandsAnswer(r.overview.islands, 'resort or airport'))), ...resortSections(r, false, h)], resortSide(r));
}

async function deskIsland(id: string) {
  const [h, d, ds, sc] = await Promise.all([loadHome(), islandData(id, 'today'), islandData(id, 'storm'), api<{ scores: Score[] }>('/api/scores')]);
  version = d.version;
  document.title = `${d.island.name} · Storm safety`;
  // A resort's or airport's page keeps the resorts sidebar it was opened from.
  const side = isResort(d) ? resortSide(await loadResorts()) : undefined;
  deskPage(h, d.island.id, [
    el(
      'nav',
      { class: 'crumbs', 'aria-label': 'Breadcrumb' },
      isResort(d) ? el('a', { href: '/resorts', 'data-nav': true, class: 'pill-btn' }, '‹ Resorts & airports') : el('a', { href: '/', 'data-nav': true, class: 'pill-btn' }, '‹ All islands'),
      el('span', { class: 'sub' }, '›'),
      el('span', { class: 'here' }, d.island.name),
    ),
    el('section', { class: 'cols', 'aria-label': d.island.name }, el('div', { class: 'col' }, mmsLine(d), heading(d, 'big'), placeNote(d), impactMeter(d), airportNow(d)), el('div', { class: 'col' }, updateCard(d))),
    chartBlock(d, 'decision', undefined, `${d.island.name} · ${chartTitle(d).replace(/^T/, 't')}`),
    el('section', { class: 'details', 'aria-label': 'Details' }, el('h2', {}, 'Details'), el('div', { class: 'narrow' }, ...stormRows(d), figures(d), mmsSection(d)), notes()),
    el(
      'section',
      { id: 'analysis', class: 'details', 'aria-label': 'Analysis' },
      el('h2', {}, 'Why it changed and how sure we are'),
      el('p', { class: 'sub' }, 'From when the storm formed: its strength, distance and speed, rain totals, waves and model scores. Wind, rain and sea are in the graph above. This app shows what changed; it does not split a change into causes.'),
      chartBlock(ds, 'analysis', sc.scores),
    ),
  ], side);
}

// ------------------------------------------------------------------ sign-in and live updates
function loginScreen() {
  const input = el('input', { type: 'password', autocomplete: 'current-password', 'aria-label': 'Passphrase', placeholder: 'Passphrase', required: true, maxlength: 200 });
  const msg = el('p', { class: 'sub', role: 'status' });
  const form = el('form', { class: 'login' }, el('h1', {}, 'Storm safety'), el('p', { class: 'sub' }, 'Sign in to see every island.'), input, el('button', { type: 'submit', class: 'primary' }, 'Sign in'), msg);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    msg.textContent = '';
    api('/api/login', { method: 'POST', body: JSON.stringify({ passphrase: input.value }) })
      .then(() => {
        listen();
        return route();
      })
      .catch((err: unknown) => {
        msg.textContent = err instanceof ApiError ? err.message : 'Could not sign in.';
      });
  });
  root.replaceChildren(el('main', { class: 'page' }, form));
  input.focus();
}

function listen() {
  const es = new EventSource('/api/events');
  es.addEventListener('version', (e) => {
    const v = Number((e as MessageEvent<string>).data);
    if (v !== version) {
      const y = window.scrollY;
      void show().then(() => window.scrollTo(0, y));
    }
  });
}

void api<{ owner: boolean }>('/api/me').then((me) => {
  if (!me.owner) return loginScreen();
  listen();
  return route();
});
