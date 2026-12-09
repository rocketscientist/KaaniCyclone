// Friend page: one island, text first, readable on a weak connection. Refreshes every 5 minutes.
import { el, api, ApiError, when, ago, num, cap, max, dayPart, alertBadge, impactChip, staleSources, LEVEL_NAMES, H, type Ages, type Alert, type Span } from './lib.ts';

interface FriendData {
  ages: Ages;
  island: { name: string; atoll: string };
  generatedAt: number;
  times: number[];
  alerts: Alert[];
  impact: { levels: number[]; maxLevel: number; worst: Span | null };
  storms: {
    name: string | null;
    agency: string;
    now: { category: { name: string } | null; windKmh: number | null; distanceKm: number; bearingFromPlace: string };
    closest: { t: number; km: number; direction: string; windKmh: number | null } | null;
    motion: { kmh: number; toward: string } | null;
  }[];
  wind: { median: (number | null)[]; p90: (number | null)[] };
  gust: { p90: (number | null)[] };
  rain: { median: (number | null)[]; rolling24: (number | null)[] };
  waves: { hs: (number | null)[] };
  boats: number[];
}

const root = document.getElementById('app')!;
const token = location.pathname.split('/')[2] ?? '';

async function load() {
  let d: FriendData;
  try {
    d = await api<FriendData>(`/api/f/${encodeURIComponent(token)}`);
  } catch (e) {
    root.replaceChildren(el('main', { class: 'page friend' }, el('h1', {}, 'Storm update'), el('p', {}, e instanceof ApiError ? e.message : 'Could not load. This page tries again every 5 minutes.')));
    return;
  }
  const from = Math.max(0, d.times.findIndex((t) => t >= d.generatedAt - H));
  const fut = <T,>(a: T[]) => a.slice(from);
  const pk = (a: (number | null)[]) => {
    let k = -1;
    for (let i = from; i < a.length; i++) if (a[i] !== null && (k < 0 || a[i]! > a[k]!)) k = i;
    return k;
  };
  const w = pk(d.wind.median);
  const boatsAt = d.boats.findIndex((v, i) => i >= from && v === 1);
  const lv = d.impact.maxLevel;
  const stale = staleSources(d.ages);
  document.title = `${d.island.name} · Storm update`;
  root.replaceChildren(
    el(
      'main',
      { class: 'page friend' },
      stale.length ? el('div', { class: 'stale', role: 'alert' }, `Out of date: ${stale.join(', ')} not updated in the last hour.`) : null,
      el('p', { class: 'sub' }, `Updated ${ago(Math.max(d.ages.models ?? 0, d.ages.mms ?? 0) || null)}`),
      el('h1', {}, d.island.atoll === d.island.name ? d.island.name : `${d.island.name}, ${d.island.atoll}`),
      ...(d.alerts.length
        ? d.alerts.map((a) => el('section', { class: 'card' }, alertBadge(a.level), el('h2', {}, a.headline || a.event), el('p', {}, a.description), el('p', { class: 'sub' }, `Maldives Meteorological Service · issued ${when(a.sent)}${a.expires ? ` · until ${when(a.expires)}` : ''}`)))
        : [el('p', {}, 'No Maldives Meteorological Service alert is in force for this atoll.')]),
      el(
        'section',
        {},
        el('h2', {}, impactChip(lv), ` Impact level ${lv} · ${LEVEL_NAMES[lv]}`),
        el('p', {}, d.impact.worst ? `Worst ${dayPart(d.impact.worst.start)}, ${when(d.impact.worst.start)} to ${when(d.impact.worst.end + H)}.` : 'No threshold exceeded in the current forecast. That is not a promise of calm weather.'),
        el(
          'ul',
          {},
          el('li', {}, w >= 0 ? `Strongest wind ${num(d.wind.median[w])} km/h around ${when(d.times[w]!)}, gusts possibly ${num(d.gust.p90[w])} km/h.` : 'No wind forecast.'),
          el('li', {}, `Rain: up to ${num(max(fut(d.rain.rolling24)))} mm in 24 hours.`),
          el('li', {}, `Waves up to ${num(max(fut(d.waves.hs)), 1)} m.`),
          el('li', {}, boatsAt >= 0 ? `Boat travel unsafe from ${when(d.times[boatsAt]!)} (wind 40 km/h or waves 2.5 m).` : 'Boat travel: wind and waves stay under the unsafe limits in this forecast.'),
        ),
      ),
      ...d.storms.map((st) =>
        el(
          'section',
          {},
          el('h2', {}, `Cyclone ${st.name ? cap(st.name.toLowerCase()) : ''}`),
          el('p', {}, `${st.now.category?.name ?? 'Storm'}, ${st.now.windKmh ?? '–'} km/h at the centre (${st.agency}), ${st.now.distanceKm} km ${st.now.bearingFromPlace} of you.${st.motion ? ` Moving ${st.motion.toward} at ${st.motion.kmh} km/h.` : ''}`),
          st.closest ? el('p', {}, `Closest around ${when(st.closest.t)}: ${st.closest.km} km ${st.closest.direction}.`) : null,
        ),
      ),
      el('p', { class: 'sub' }, 'Follow official MMS instructions first. This page is a private summary from public forecasts and can be wrong.'),
    ),
  );
}

void load();
setInterval(() => void load(), 5 * 60_000);
