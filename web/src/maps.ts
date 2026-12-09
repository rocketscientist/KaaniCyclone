// The two "Where" maps of the design (source/track.py and source/maps.py): the storm's whole path
// since it formed, and the islands with their worst windows. Plain lat/lon projection: within ten
// degrees of the equator the distortion is under 2%, so one scale serves both axes.
import { COAST } from './coast.ts';
import { ISLANDS, REEFS } from './outlines.ts';
import { el, s, H, when, hhmm, dayShort, dayLong, dayDate, hourOfDay, cap, catClass, LEVEL_NAMES, type IslandSummary, type MapStorm } from './lib.ts';

type LL = { lat: number; lon: number };
type XY = [number, number];
interface Pt extends LL {
  t: number;
  windKmh: number | null;
  agency: string;
  code: string | null;
  observed: boolean;
  speedKmh: number | null;
}

// Reference point for "the storm that matters": the middle of the atoll chain.
const MALDIVES: LL = { lat: 3.2, lon: 73.3 };
// Islands west of this longitude get their callout on the left, as in the design.
const SPLIT_LON = 73.25;
const KM_PER_DEG = 111.2;

const CAT_NAME: Record<string, string> = {
  'IMD:LOW': 'Low', 'IMD:D': 'Depression', 'IMD:DD': 'Deep Depression', 'IMD:CS': 'Cyclonic Storm', 'IMD:SCS': 'Severe Cyclonic Storm',
  'IMD:VSCS': 'Very Severe Cyclonic Storm', 'IMD:ESCS': 'Extremely Severe Cyclonic Storm', 'IMD:SUCS': 'Super Cyclonic Storm',
  'MFR:DIST': 'Disturbance', 'MFR:TD': 'Tropical Depression', 'MFR:MTS': 'Moderate Tropical Storm', 'MFR:STS': 'Severe Tropical Storm',
  'MFR:TC': 'Tropical Cyclone', 'MFR:ITC': 'Intense Tropical Cyclone', 'MFR:VITC': 'Very Intense Tropical Cyclone',
  'JTWC:TD': 'Tropical Depression', 'JTWC:TS': 'Tropical Storm', 'JTWC:C1': 'Category 1', 'JTWC:C2': 'Category 2', 'JTWC:C3': 'Category 3',
  'JTWC:C4': 'Category 4', 'JTWC:C5': 'Category 5',
};
const CAT_SHORT: Record<string, string> = { 'JTWC:C1': 'Cat 1', 'JTWC:C2': 'Cat 2', 'JTWC:C3': 'Cat 3', 'JTWC:C4': 'Cat 4', 'JTWC:C5': 'Cat 5' };
// km/h on each agency's own averaging period; [from, to], to null = and above.
const CAT_RANGE: Record<string, [number, number | null]> = {
  'IMD:D': [31, 49], 'IMD:DD': [50, 61], 'IMD:CS': [62, 88], 'IMD:SCS': [89, 117], 'IMD:VSCS': [118, 166], 'IMD:ESCS': [167, 221], 'IMD:SUCS': [222, null],
  'MFR:TD': [52, 61], 'MFR:MTS': [63, 87], 'MFR:STS': [89, 117], 'MFR:TC': [118, 165], 'MFR:ITC': [167, 213], 'MFR:VITC': [215, null],
  'JTWC:TD': [0, 61], 'JTWC:TS': [63, 117], 'JTWC:C1': [119, 153], 'JTWC:C2': [154, 177], 'JTWC:C3': [178, 208], 'JTWC:C4': [209, 253], 'JTWC:C5': [254, null],
};
const AVG_MIN: Record<string, number> = { JTWC: 1, IMD: 3, MFR: 10 };
const LANDS: [string, number, number][] = [['Sri Lanka', 7.75, 80.7], ['India', 11.2, 78.2]];
const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, system-ui, sans-serif';

// ------------------------------------------------------------------ geometry
function km(a: LL, b: LL): number {
  const r = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lon - a.lon) * r) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}
function compass(a: LL, b: LL): string {
  const r = Math.PI / 180;
  const y = Math.sin((b.lon - a.lon) * r) * Math.cos(b.lat * r);
  const x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lon - a.lon) * r);
  const deg = ((Math.atan2(y, x) / r) % 360 + 360) % 360;
  return COMPASS[Math.round(deg / 22.5) % 16] ?? 'N';
}
/** The way a forecast track heads, 24 h leg by leg, repeats merged: "WSW then W". */
function headings(pts: { t: number; lat: number; lon: number }[]): string {
  const first = pts[0];
  const last = pts[pts.length - 1];
  if (!first || !last) return '';
  const out: string[] = [];
  for (let t = first.t; t < last.t; t += 24 * H) {
    const a = posAt(pts, t);
    const b = posAt(pts, Math.min(t + 24 * H, last.t));
    // A short leg (a slow or stalling storm) gives a meaningless direction.
    if (!a || !b || km(a, b) < 30) continue;
    const c = compass(a, b);
    if (out[out.length - 1] !== c) out.push(c);
  }
  return out.join(' then ');
}
function at<T>(a: readonly T[], i: number): T {
  const v = a[Math.max(0, Math.min(a.length - 1, i))];
  if (v === undefined) throw new Error('empty list');
  return v;
}
const f1 = (v: number) => (Math.round(v * 10) / 10).toString();

/** Smooth line through the points (Catmull-Rom as cubic Béziers). */
function smooth(p: XY[]): string {
  if (!p.length) return '';
  let d = `M${f1(at(p, 0)[0])},${f1(at(p, 0)[1])}`;
  for (let i = 0; i < p.length - 1; i++) {
    const [p0, a, b, p3] = [at(p, i - 1), at(p, i), at(p, i + 1), at(p, i + 2)];
    d += ` C${f1(a[0] + (b[0] - p0[0]) / 6)},${f1(a[1] + (b[1] - p0[1]) / 6)} ${f1(b[0] - (p3[0] - a[0]) / 6)},${f1(b[1] - (p3[1] - a[1]) / 6)} ${f1(b[0])},${f1(b[1])}`;
  }
  return d;
}

class Frame {
  W: number;
  H: number;
  k: number;
  lon0: number;
  lat1: number;
  constructor(W: number, lon0: number, lon1: number, lat0: number, lat1: number) {
    this.W = W;
    this.lon0 = lon0;
    this.lat1 = lat1;
    this.k = W / (lon1 - lon0);
    this.H = Math.round((lat1 - lat0) * this.k);
  }
  P = (lat: number, lon: number): XY => [(lon - this.lon0) * this.k, (this.lat1 - lat) * this.k];
  latAt = (y: number) => this.lat1 - y / this.k;
  lonAt = (x: number) => this.lon0 + x / this.k;
  inside = ([x, y]: XY, m = 0) => x >= m && x <= this.W - m && y >= m && y <= this.H - m;
  px = (kmv: number) => (kmv / KM_PER_DEG) * this.k;
}

// ------------------------------------------------------------------ text and label placement
let measure: CanvasRenderingContext2D | null | undefined;
function textW(str: string, size: number, weight: number): number {
  if (measure === undefined) measure = document.createElement('canvas').getContext('2d');
  if (!measure) return str.length * size * 0.56;
  measure.font = `${weight} ${size}px ${FONT}`;
  return measure.measureText(str).width;
}

type Box = [number, number, number, number];
type Anchor = 'start' | 'middle' | 'end';

/** Keeps labels from landing on each other or on the callout boxes; a label with no free spot is left out. */
class Placer {
  boxes: Box[] = [];
  f: Frame;
  constructor(f: Frame) {
    this.f = f;
  }
  block(b: Box) {
    this.boxes.push(b);
  }
  box(x: number, y: number, str: string, size: number, weight: number, anchor: Anchor): Box {
    const w = textW(str, size, weight);
    const x0 = anchor === 'start' ? x : anchor === 'end' ? x - w : x - w / 2;
    return [x0 - 2, y - size * 0.85, x0 + w + 2, y + size * 0.3];
  }
  free(b: Box) {
    if (b[0] < 2 || b[2] > this.f.W - 2 || b[1] < 2 || b[3] > this.f.H - 2) return false;
    return !this.boxes.some((o) => b[0] < o[2] && b[2] > o[0] && b[1] < o[3] && b[3] > o[1]);
  }
  /** First free candidate, reserved and returned; null when none fits. */
  place(cands: [number, number, Anchor][], str: string, size: number, weight: number): [number, number, Anchor] | null {
    for (const c of cands) {
      const b = this.box(c[0], c[1], str, size, weight, c[2]);
      if (this.free(b)) {
        this.boxes.push(b);
        return c;
      }
    }
    return null;
  }
}

function txt(x: number, y: number, str: string, size: number, cls: string, anchor: Anchor = 'start', weight = 400, halo = true): SVGTextElement {
  return s('text', { x, y, 'font-size': size, 'font-weight': weight, 'text-anchor': anchor, class: `${cls}${halo ? ' mhalo' : ''}` }, str);
}

// ------------------------------------------------------------------ storm data helpers
const stormName = (st: MapStorm) => (st.name ? cap(st.name.toLowerCase()) : st.id);
const catName = (p: { agency: string; code: string | null }) => CAT_NAME[`${p.agency}:${p.code ?? ''}`] ?? p.code ?? '';
const catShort = (p: { agency: string; code: string | null }) => CAT_SHORT[`${p.agency}:${p.code ?? ''}`] ?? p.code ?? '';
const ptClass = (p: { agency: string; code: string | null }) => catClass(p.agency, p.code);

/** Best track up to the latest analysis (observed), then the latest advisory's forecast. */
function pathOf(st: MapStorm): Pt[] {
  const agency = st.agency ?? 'JTWC';
  const t0 = st.track[0]?.t ?? Infinity;
  // The observed track is the leading agency's own (IMD's, or JTWC's best track), on its scale.
  const obs: Pt[] = st.best.filter((b) => b.t < t0).map((b) => ({ t: b.t, lat: b.lat, lon: b.lon, windKmh: b.windKmh, agency, code: b.category, observed: true, speedKmh: b.speedKmh }));
  const fc: Pt[] = st.track.map((p) => ({ t: p.t, lat: p.lat, lon: p.lon, windKmh: p.windKmh, agency, code: p.category, observed: p.tau === 0, speedKmh: p.speedKmh }));
  // While JTWC's newer warning leads, the positions are its own but the names and colours are IMD's, the
  // official centre for the Maldives, wherever IMD gives a stage for that time; outside that, JTWC's.
  const imd = st.imd;
  const imdAt = (t: number) => {
    if (!imd || t > imd.until) return null;
    let code: string | null = null;
    for (const g of imd.stages) if (g.from <= t) code = g.code;
    return code;
  };
  return [...obs, ...fc].map((p) => {
    const code = imdAt(p.t);
    return code ? { ...p, agency: 'IMD', code } : p;
  });
}

/** The point to draw at "now": IMD's bulletin headline can name a newer stage than its track's last point. */
function current(st: MapStorm, p: Pt, t: number): Pt {
  return st.stageNow && Math.abs(t - Date.now() / 1000) < 3 * H ? { ...p, agency: 'IMD', code: st.stageNow.category } : p;
}

const C16 = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
/** "moving SW at 13 km/h", from the observed motion. */
const movingText = (st: MapStorm) => (st.motionNow ? `moving ${C16[Math.round(st.motionNow.bearingDeg / 22.5) % 16] ?? ''} at ${st.motionNow.kmh} km/h` : '');

/** Position at time t along a timed path, or null outside it. */
function posAt<T extends LL & { t: number }>(path: readonly T[], t: number): LL | null {
  for (let i = 1; i < path.length; i++) {
    const a = at(path, i - 1);
    const b = at(path, i);
    if (t >= a.t && t <= b.t) {
      const u = b.t === a.t ? 0 : (t - a.t) / (b.t - a.t);
      return { lat: a.lat + (b.lat - a.lat) * u, lon: a.lon + (b.lon - a.lon) * u };
    }
  }
  return path.length === 1 && path[0]?.t === t ? path[0] : null;
}
/** The path point that starts the segment holding time t: a category holds from the time it is given
 * until the next point gives another, as in "became a Severe Cyclonic Storm at 17:00". */
function pointAt(path: readonly Pt[], t: number): Pt | undefined {
  let out = path[0];
  for (const p of path) if (p.t <= t) out = p;
  return out;
}

function closestToMaldives(st: MapStorm): number {
  return Math.min(Infinity, ...pathOf(st).map((p) => km(p, MALDIVES)));
}
function mainStorm(storms: MapStorm[]): MapStorm | undefined {
  return [...storms].filter((st) => st.track.length).sort((a, b) => closestToMaldives(a) - closestToMaldives(b))[0];
}

function nearestIsland(isl: IslandSummary[], p: LL): { r: IslandSummary; km: number } | null {
  let best: { r: IslandSummary; km: number } | null = null;
  for (const r of isl) {
    const d = km(r, p);
    if (!best || d < best.km) best = { r, km: d };
  }
  return best;
}

/** How far along the storm's own motion an earlier forecast's position lies (positive: it expected the storm farther on). */
function alongKm(actual: LL, expected: LL, heading: LL | null): number {
  const d = km(actual, expected);
  if (!heading) return d;
  const r = Math.PI / 180;
  const ex = (expected.lon - actual.lon) * Math.cos(actual.lat * r);
  const ey = expected.lat - actual.lat;
  const hx = (heading.lon - actual.lon) * Math.cos(actual.lat * r);
  const hy = heading.lat - actual.lat;
  const n = Math.hypot(hx, hy);
  return n ? (((ex * hx + ey * hy) / n) * KM_PER_DEG) : d;
}

// ------------------------------------------------------------------ shared layers
interface Atoll extends LL {
  name: string;
  rx: number;
  ry: number;
  level: number;
}
/** Atolls drawn from their islands, tinted by the highest impact level among them (MMS alerts stay off the maps). */
/** Gale radius (km) at time t, between the forecast points that carry one. */
function galeAt(track: MapStorm['track'], t: number): number | null {
  for (let i = 1; i < track.length; i++) {
    const a = track[i - 1]!;
    const b = track[i]!;
    if (t < a.t || t > b.t) continue;
    if (a.galeKm === null || b.galeKm === null) return a.galeKm ?? b.galeKm;
    return a.galeKm + ((b.galeKm - a.galeKm) * (t - a.t)) / (b.t - a.t || 1);
  }
  return null;
}

function atolls(isl: IslandSummary[], level: (r: IslandSummary) => number): Atoll[] {
  const by = new Map<string, IslandSummary[]>();
  for (const r of isl) by.set(r.atoll, [...(by.get(r.atoll) ?? []), r]);
  return [...by].map(([name, rs]) => {
    const lats = rs.map((r) => r.lat);
    const lons = rs.map((r) => r.lon);
    return {
      name,
      lat: (Math.min(...lats) + Math.max(...lats)) / 2,
      lon: (Math.min(...lons) + Math.max(...lons)) / 2,
      // Islands sit on the rim, so the reef reaches a little past the outermost ones.
      rx: (Math.max(...lons) - Math.min(...lons)) / 2 + 0.05,
      ry: (Math.max(...lats) - Math.min(...lats)) / 2 + 0.05,
      level: Math.max(...rs.map(level)),
    };
  });
}

/** Real reef edges and island coastlines. Each reef ring joins the atoll of the island nearest it, so the reefs
 * carry the atoll's impact tint and its tooltip. */
function drawOutlines(g: SVGGElement, f: Frame, isl: IslandSummary[], level: (r: IslandSummary) => number) {
  const ringD = (ring: [number, number][]) => `M${ring.map(([lon, lat]) => f.P(lat, lon).map(f1).join(',')).join('L')}Z`;
  const lv = new Map(atolls(isl, level).map((a) => [a.name, a.level]));
  const byAtoll = new Map<string, string[]>();
  for (const ring of REEFS) {
    const lon = ring.reduce((m, p) => m + p[0], 0) / ring.length;
    const lat = ring.reduce((m, p) => m + p[1], 0) / ring.length;
    // Squared degrees, not km: this runs for every reef on every slider step, and only the ordering matters.
    let best = 0.5 ** 2;
    let name = '';
    for (const r of isl) {
      const d = (r.lon - lon) ** 2 + (r.lat - lat) ** 2;
      if (d < best) {
        best = d;
        name = r.atoll;
      }
    }
    const ds = byAtoll.get(name) ?? [];
    ds.push(ringD(ring));
    byAtoll.set(name, ds);
  }
  for (const [name, ds] of byAtoll) {
    const l = lv.get(name) ?? 0;
    g.append(s('path', { d: ds.join(''), class: `ab reef ab-lv${l}` }, name ? s('title', {}, `${name}: impact level ${l}, ${LEVEL_NAMES[l] ?? ''}`) : null));
  }
  g.append(s('path', { d: ISLANDS.map(ringD).join(''), class: 'isle' }));
}

// EOxCloudless 2024 (Sentinel-2), Web Mercator tiles; CC BY-NC-SA 4.0, credited on the map whenever it is shown. 2024, not
// 2025: the 2025 mosaic has a bright glint strip across the northern atolls.
const SAT_URL = 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g';
// Most of the frame is open ocean: the cap keeps a retina screen from pulling a hundred tiles of it.
const SAT_MAX_TILES = 48;

/** Satellite tiles under the vector layers, each placed by its own lat/lon bounds: the map is plain lat/lon and the
 * tiles are Mercator, which near the equator differ by under 1%. */
function drawSatellite(g: SVGGElement, f: Frame) {
  const tx = (lon: number, n: number) => Math.floor(((lon + 180) / 360) * n);
  const ty = (lat: number, n: number) => Math.floor(((1 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / Math.PI) / 2) * n);
  const lonOf = (x: number, n: number) => (x / n) * 360 - 180;
  const latOf = (y: number, n: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
  const lat0 = f.latAt(f.H);
  const lon1 = f.lonAt(f.W);
  // The zoom whose tiles come closest to one image pixel per screen pixel, lowered until the tile count fits.
  let z = Math.max(1, Math.min(12, Math.ceil(Math.log2((f.k * devicePixelRatio * 360) / 256))));
  const count = (n: number) => (tx(lon1, n) - tx(f.lon0, n) + 1) * (ty(lat0, n) - ty(f.lat1, n) + 1);
  while (z > 1 && count(2 ** z) > SAT_MAX_TILES) z--;
  const n = 2 ** z;
  for (let y = ty(f.lat1, n); y <= ty(lat0, n); y++) {
    for (let x = tx(f.lon0, n); x <= tx(lon1, n); x++) {
      // Whole-pixel edges, so neighbouring tiles meet without an anti-aliased seam.
      const [x0, y0] = f.P(latOf(y, n), lonOf(x, n)).map(Math.round) as XY;
      const [x1, y1] = f.P(latOf(y + 1, n), lonOf(x + 1, n)).map(Math.round) as XY;
      g.append(s('image', { href: `${SAT_URL}/${z}/${y}/${x}.jpg`, x: x0, y: y0, width: x1 - x0, height: y1 - y0, preserveAspectRatio: 'none' }));
    }
  }
}

/** The maps' data credits, which the licences require wherever the outlines or the photo show. Set under each map
 * rather than in it: the islands map's callout columns reach the bottom corners on a phone. */
export function mapCredit(sat: boolean): HTMLElement[] {
  const link = (href: string, str: string) => el('a', { href, target: '_blank', rel: 'noopener' }, str);
  const osm = link('https://www.openstreetmap.org/copyright', '© OpenStreetMap contributors');
  return sat ? [link('https://cloudless.eox.at', 'Imagery: EOxCloudless 2024 by EOX IT Services GmbH (contains modified Copernicus Sentinel data 2024)'), osm] : [osm];
}

function drawCoast(g: SVGGElement, f: Frame, placer: Placer) {
  const lat0 = f.latAt(f.H);
  const lon1 = f.lonAt(f.W);
  for (const ring of COAST) {
    const lons = ring.map((p) => p[0]);
    const lats = ring.map((p) => p[1]);
    if (Math.max(...lons) < f.lon0 || Math.min(...lons) > lon1 || Math.max(...lats) < lat0 || Math.min(...lats) > f.lat1) continue;
    g.append(s('polygon', { points: ring.map(([lon, lat]) => f.P(lat, lon).map(f1).join(',')).join(' '), class: 'coast' }));
  }
  for (const [name, lat, lon] of LANDS) {
    const [x, y] = f.P(lat, lon);
    if (!f.inside([x, y], 24)) continue;
    const c = placer.place([[x, y, 'middle']], name, 9, 500);
    if (c) g.append(txt(c[0], c[1], name, 9, 't-ink3', 'middle', 500, false));
  }
}

function fmtLat(lat: number) {
  return lat > 0 ? `${lat}°N` : lat < 0 ? `${-lat}°S` : '0°';
}

/** Graticule hairlines every degree, labelled more sparsely on wide frames; a label with no free spot is left out. */
function drawGrid(g: SVGGElement, f: Frame, placer: Placer) {
  const lat0 = f.latAt(f.H);
  const lon1 = f.lonAt(f.W);
  const latStep = f.lat1 - lat0 > 12 ? 2 : 1;
  const lonStep = lon1 - f.lon0 > 24 ? 4 : lon1 - f.lon0 > 8 ? 2 : 1;
  for (let lat = Math.ceil(lat0); lat <= f.lat1; lat++) {
    const y = f.P(lat, 0)[1];
    g.append(s('line', { x1: 0, x2: f.W, y1: y, y2: y, class: lat === 0 ? 'ln grid eq' : 'ln grid' }));
    const c = lat % latStep === 0 && y > 12 ? placer.place([[6, y - 3, 'start']], fmtLat(lat), 8, 400) : null;
    if (c) g.append(txt(c[0], c[1], fmtLat(lat), 8, 't-ink3', 'start', 400, false));
  }
  for (let lon = Math.ceil(f.lon0); lon <= lon1; lon++) {
    const x = f.P(0, lon)[0];
    g.append(s('line', { x1: x, x2: x, y1: 0, y2: f.H, class: 'ln grid' }));
    const c = lon % lonStep === 0 && x > 30 && x < f.W - 30 ? placer.place([[x + 3, f.H - 6, 'start']], `${lon}°E`, 8, 400) : null;
    if (c) g.append(txt(c[0], c[1], `${lon}°E`, 8, 't-ink3', 'start', 400, false));
  }
}

/** A cone that widens with the ensemble spread, offset across the track's direction at each forecast point. */
function conePath(f: Frame, st: MapStorm, path: Pt[], until = Infinity): { d: string; lower: XY[] } | null {
  const c0 = st.track[0];
  if (!c0) return null;
  const pts: { p: LL; r: number }[] = [{ p: c0, r: 0 }];
  for (const c of st.cone.filter((x) => x.t <= until)) {
    const p = posAt(path, c.t);
    if (p && c.km !== null) pts.push({ p, r: f.px(c.km) });
  }
  if (pts.length < 2) return null;
  const xy = pts.map((q) => f.P(q.p.lat, q.p.lon));
  const left: XY[] = [];
  const right: XY[] = [];
  xy.forEach((p, i) => {
    const a = at(xy, i - 1);
    const b = at(xy, i + 1);
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const n = Math.hypot(dx, dy) || 1;
    const r = at(pts, i).r;
    left.push([p[0] - (dy / n) * r, p[1] + (dx / n) * r]);
    right.push([p[0] + (dy / n) * r, p[1] - (dx / n) * r]);
  });
  // "Lower" is the edge drawn lower on screen, where the design puts the cone's caption.
  const lower = (left.reduce((m, p) => m + p[1], 0) > right.reduce((m, p) => m + p[1], 0) ? left : right);
  return { d: `${smooth(left)} L${smooth([...right].reverse()).slice(1)} Z`, lower };
}

/** Arrow on the frame's edge pointing at something outside it, with a label beside it. */
function edgeMarker(g: SVGGElement, f: Frame, placer: Placer, target: XY, cls: string, lines: [string, string | null]) {
  const cx = f.W / 2;
  const cy = f.H / 2;
  const dx = target[0] - cx;
  const dy = target[1] - cy;
  const t = Math.min(Math.abs((cx - 14) / (dx || 1e-9)), Math.abs((cy - 14) / (dy || 1e-9)));
  const ex = cx + dx * t;
  const ey = cy + dy * t;
  const ang = (Math.atan2(dy, dx) * 180) / Math.PI;
  g.append(s('path', { d: 'M-4.5,-4.5 L5.5,0 L-4.5,4.5 Z', transform: `translate(${f1(ex)},${f1(ey)}) rotate(${Math.round(ang)})`, class: `f-cat ${cls} mstroke`, 'stroke-width': 1 }));
  placer.block([ex - 8, ey - 8, ex + 8, ey + 8]);
  // Beside the arrow, inward; on a crowded edge, the first spot where both lines fit.
  const base = ey > f.H - 30 ? ey - 14 : ey < 30 ? ey + 14 : ey - 2;
  for (const anchor of (ex > cx ? ['end', 'start'] : ['start', 'end']) as Anchor[]) {
    const tx = ex + (anchor === 'end' ? -12 : 12);
    for (const ty of [base, base - 14, base + 14, base - 28]) {
      const b1 = placer.box(tx, ty, lines[0], 9.5, 600, anchor);
      const b2 = lines[1] ? placer.box(tx, ty + 11.5, lines[1], 8.5, 400, anchor) : null;
      if (!placer.free(b1) || (b2 && !placer.free(b2))) continue;
      placer.block(b1);
      g.append(txt(tx, ty, lines[0], 9.5, 't-ink', anchor, 600));
      if (b2 && lines[1]) {
        placer.block(b2);
        g.append(txt(tx, ty + 11.5, lines[1], 8.5, 't-ink2', anchor, 400));
      }
      return;
    }
  }
}

/** Other storms, outside the frame: where they are from the nearest island. */
function farStorms(g: SVGGElement, f: Frame, placer: Placer, storms: MapStorm[], isl: IslandSummary[], skip?: MapStorm) {
  for (const st of storms) {
    if (st === skip) continue;
    const now = st.track[0];
    if (!now) continue;
    const xy = f.P(now.lat, now.lon);
    if (f.inside(xy)) continue;
    const near = nearestIsland(isl, now);
    const dist = near ? `${Math.round(near.km).toLocaleString('en')} km ${compass(near.r, now)}` : '';
    edgeMarker(g, f, placer, xy, catClass(st.agency, now.category), [`${stormName(st)}${dist ? `, ${dist}` : ''}`, near ? `of ${near.r.name}` : null]);
  }
}

function frameSvg(f: Frame, cls: string, label: string): { svg: SVGSVGElement; g: SVGGElement } {
  const svg = s('svg', { width: f.W, height: f.H, viewBox: `0 0 ${f.W} ${f.H}`, class: `map ${cls}`, role: 'img', 'aria-label': label });
  const id = `clip-${cls}-${Math.round(Math.random() * 1e9)}`;
  // Shallow around the atoll chain, deepening offshore: a depth tone instead of a flat sea.
  const [mx, my] = f.P(MALDIVES.lat, MALDIVES.lon);
  svg.append(
    s(
      'defs',
      {},
      s('clipPath', { id }, s('rect', { x: 0, y: 0, width: f.W, height: f.H, rx: 12 })),
      s('radialGradient', { id: `${id}-sea`, gradientUnits: 'userSpaceOnUse', cx: mx, cy: my, r: Math.hypot(f.W, f.H) * 0.6 }, s('stop', { offset: 0, class: 'sea-shallow' }), s('stop', { offset: 1, class: 'sea-deep' })),
    ),
  );
  const g = s('g', { 'clip-path': `url(#${id})` });
  g.append(s('rect', { x: 0, y: 0, width: f.W, height: f.H, fill: `url(#${id}-sea)` }));
  svg.append(g);
  return { svg, g };
}

// ------------------------------------------------------------------ storm path map
export function stormPathMap(storms: MapStorm[], isl: IslandSummary[], width: number, sat: boolean): SVGSVGElement {
  const big = width >= 640;
  const main = mainStorm(storms);
  const path = main ? pathOf(main) : [];
  const frame: LL[] = [...path, ...isl];
  if (!main || !frame.length) {
    const f = new Frame(width, 70, 77, -1, 8);
    const { svg, g } = frameSvg(f, 'trkmap', 'No active storm');
    g.append(txt(f.W / 2, f.H / 2, 'No active storm', 13, 't-ink3', 'middle', 500, false));
    return svg;
  }
  let lon0 = Math.min(...frame.map((p) => p.lon)) - (big ? 1.2 : 0.8);
  let lon1 = Math.max(...frame.map((p) => p.lon)) + (big ? 1.2 : 0.8);
  let lat0 = Math.min(...frame.map((p) => p.lat)) - 0.7;
  let lat1 = Math.max(...frame.map((p) => p.lat)) + 0.7;
  // Between a strip and a square: a path along the equator should not become a thin line, nor a
  // north-going one a tower.
  const k = width / (lon1 - lon0);
  const hMin = width * (big ? 0.34 : 0.5);
  const hMax = width * (big ? 0.62 : 0.85);
  if ((lat1 - lat0) * k < hMin) {
    const add = (hMin / k - (lat1 - lat0)) / 2;
    lat0 -= add;
    lat1 += add;
  } else if ((lat1 - lat0) * k > hMax) {
    const add = (((lat1 - lat0) * width) / hMax - (lon1 - lon0)) / 2;
    lon0 -= add;
    lon1 += add;
  }
  const f = new Frame(width, lon0, lon1, lat0, lat1);
  const name = stormName(main);
  const { svg, g } = frameSvg(f, 'trkmap', `${name}'s path coloured by category: observed since it formed and forecast, with earlier forecasts and where they expected it to be now`);
  const placer = new Placer(f);
  if (sat) {
    svg.classList.add('sat');
    drawSatellite(g, f);
  }
  drawGrid(g, f, placer);
  drawCoast(g, f, placer);
  drawOutlines(g, f, isl, (r) => r.maxLevel);
  // "Maldives" beside the chain's north end, where the path rarely runs.
  const top = isl.reduce<IslandSummary | undefined>((m, r) => (!m || r.lat > m.lat ? r : m), undefined);
  if (top) {
    const [x, y] = f.P(top.lat - 0.3, Math.min(...isl.map((r) => r.lon)) - 0.15);
    const c = placer.place([[x, y, 'end'], [x + 0.5 * f.k, y - 14, 'start']], 'Maldives', 10, 600);
    if (c) g.append(txt(c[0], c[1], 'Maldives', 10, 't-ink2', c[2], 600));
  }

  const now = at(main.track, 0);
  const nowXY = f.P(now.lat, now.lon);
  placer.block([nowXY[0] - 10, nowXY[1] - 10, nowXY[0] + 10, nowXY[1] + 10]);
  const cone = conePath(f, main, path);
  if (cone) g.append(s('path', { d: cone.d, class: 'cone cone-path' }));

  // Earlier forecasts: dashed, with where each expected the storm to be now.
  const earlier = [...main.earlier].sort((a, b) => a.baseTime - b.baseTime);
  const labels: (() => void)[] = [];
  earlier.forEach((e, k2) => {
    const op = earlier.length === 1 ? 0.6 : 0.35 + (0.4 * k2) / (earlier.length - 1);
    const pts = e.points.map((p) => f.P(p.lat, p.lon));
    g.append(s('path', { d: `M${pts.map((p) => p.map(f1).join(',')).join(' L')}`, class: 'ln fc', 'stroke-width': 1, 'stroke-dasharray': '4 3', 'stroke-opacity': op }));
    const first = e.points[0];
    const last = e.points[e.points.length - 1];
    if (first && last)
      for (let t = Math.ceil(first.t / (6 * H)) * 6 * H; t <= last.t; t += 6 * H) {
        const p = posAt(e.points, t);
        if (p) {
          const [x, y] = f.P(p.lat, p.lon);
          g.append(s('circle', { cx: x, cy: y, r: 1.3, class: 'f-fc', 'fill-opacity': op }));
        }
      }
    const exp = posAt(e.points, now.t);
    if (!exp) return;
    const [ex, ey] = f.P(exp.lat, exp.lon);
    // Where each line ends: when it was issued and which way it went, so a change of direction reads at a glance.
    const end = e.points[e.points.length - 1];
    const dir = headings(e.points);
    if (big && end && dir) {
      const [lx, ly] = f.P(end.lat, end.lon);
      const lab = `${e.agency && e.agency !== main.agency ? `${e.agency} ` : ''}${when(e.baseTime)} · ${dir}`;
      labels.push(() => {
        const c = placer.place([[lx, ly - 7, 'middle'], [lx, ly + 13, 'middle'], [lx - 6, ly + 3, 'end'], [lx + 6, ly + 3, 'start']], lab, 8.5, 500);
        if (c) g.append(txt(c[0], c[1], lab, 8.5, 't-fc', c[2], 500));
      });
    }
    if (k2 === earlier.length - 1) {
      g.append(s('line', { x1: nowXY[0], y1: nowXY[1], x2: ex, y2: ey, class: 'ln ink', 'stroke-width': 1, 'stroke-dasharray': '1.5 2' }));
      const lab = big ? `${when(e.baseTime)} forecast: here by now` : `${when(e.baseTime)}: here by now`;
      labels.push(() => {
        const c = placer.place([[ex, ey - 12, 'middle'], [ex, ey + 20, 'middle']], lab, big ? 9 : 8.5, 500);
        if (c) g.append(txt(c[0], c[1], lab, big ? 9 : 8.5, 't-fc', 'middle', 500));
      });
    }
    g.append(s('rect', { x: ex - 3.5, y: ey - 3.5, width: 7, height: 7, transform: `rotate(45 ${f1(ex)} ${f1(ey)})`, class: 'diamond', 'stroke-opacity': Math.max(op, 0.6) }));
    placer.block([ex - 7, ey - 7, ex + 7, ey + 7]);
  });

  // The path, coloured by category: thick where it has been, thinner where it is forecast to go.
  for (let i = 1; i < path.length; i++) {
    const a = at(path, i - 1);
    const b = at(path, i);
    const [x1, y1] = f.P(a.lat, a.lon);
    const [x2, y2] = f.P(b.lat, b.lon);
    g.append(s('line', { x1, y1, x2, y2, class: `ln-cat ${ptClass(a)}`, 'stroke-width': b.observed ? 2.75 : 1.75, 'stroke-linecap': 'round' }));
  }
  // Dots every 6 h: closer together means slower.
  const t0 = at(path, 0).t;
  const tEnd = at(path, path.length - 1).t;
  const dayLabels: [XY, string][] = [];
  for (let t = Math.ceil(t0 / (6 * H)) * 6 * H; t <= tEnd; t += 6 * H) {
    const p = posAt(path, t);
    const q = pointAt(path, t);
    if (!p || !q) continue;
    const [x, y] = f.P(p.lat, p.lon);
    const past = t <= now.t;
    g.append(s('circle', { cx: x, cy: y, r: past ? 2 : 1.8, class: `pdot ${ptClass(q)}`, 'stroke-width': 1 }));
    if (!past && hourOfDay(t) < 6) dayLabels.push([[x, y], dayShort(t)]);
  }

  // Category changes, each labelled with the wind it crossed.
  const marks: { p: Pt; lab: string }[] = [];
  path.forEach((p, i) => {
    const prev = path[i - 1];
    const range = CAT_RANGE[`${p.agency}:${p.code ?? ''}`];
    const crossed = range && range[0] > 0 ? ` (${range[0]}+ km/h)` : p.windKmh ? ` (${p.windKmh} km/h)` : '';
    const stamp = `${dayShort(p.t)} ${hhmm(p.t)}`;
    if (!prev) marks.push({ p, lab: big ? `${catName(p)}, formed ${stamp}${crossed}` : catShort(p) });
    else if (p.code && prev.agency === p.agency && prev.code !== p.code)
      marks.push({ p, lab: big ? (p.observed ? `${catName(p)}, ${stamp}${crossed}` : `${catName(p)}, forecast ${stamp}`) : catShort(p) });
  });
  for (const m of marks) {
    const xy = f.P(m.p.lat, m.p.lon);
    if (!f.inside(xy)) continue;
    g.append(s('circle', { cx: xy[0], cy: xy[1], r: 3.5, class: `f-cat ${ptClass(m.p)} mstroke`, 'stroke-width': 1.25 }));
  }

  // Now, then labels in order of importance (each one only where it fits).
  const nowPt = current(main, pathNow(path, now.t), now.t);
  const nowCls = ptClass(nowPt);
  // How far gale-force winds reach around the centre now, labelled along the ring's top in the longest
  // wording the arc holds (this map's scale makes the ring small).
  const gk = galeAt(main.track, now.t);
  if (gk) {
    const gr = f.px(gk);
    g.append(s('circle', { cx: nowXY[0], cy: nowXY[1], r: gr, class: 'gale now' }));
    const src = main.galeSource && main.galeSource !== main.agency ? ` (${main.galeSource})` : '';
    const lab = [`gale-force winds out to ${Math.round(gk)} km${src}`, `gales to ${Math.round(gk)} km${src}`, `gales ${Math.round(gk)} km`].find((l) => textW(l, 8.5, 400) <= Math.PI * (gr + 3) * 0.8);
    if (lab) {
      const id = 'gale-arc-path';
      g.append(s('path', { id, d: `M${nowXY[0] - gr - 3},${nowXY[1]} A${gr + 3},${gr + 3} 0 0 1 ${nowXY[0] + gr + 3},${nowXY[1]}`, fill: 'none' }));
      g.append(s('text', { 'font-size': 8.5, class: 't-ink2 mhalo' }, s('textPath', { href: `#${id}`, startOffset: '50%', 'text-anchor': 'middle' }, lab)));
    }
  }
  g.append(s('circle', { cx: nowXY[0], cy: nowXY[1], r: 8, class: `ln-cat ${nowCls} now-ring` }));
  g.append(s('circle', { cx: nowXY[0], cy: nowXY[1], r: 4.5, class: `f-cat ${nowCls} mstroke`, 'stroke-width': 1.5 }));
  const nowLab = `${name} now`;
  const nc = placer.place([[nowXY[0], nowXY[1] + 22, 'middle'], [nowXY[0], nowXY[1] - 14, 'middle'], [nowXY[0] + 12, nowXY[1] + 4, 'start']], nowLab, 11, 600);
  if (nc) g.append(txt(nc[0], nc[1], nowLab, 11, 't-ink', nc[2], 600));
  const nowSub = [catName(nowPt), movingText(main)].filter(Boolean).join(' · ');
  const ns = nc ? placer.place([[nc[0], nc[1] + 12, nc[2]], [nc[0], nc[1] - 13, nc[2]]], nowSub, 9, 400) : null;
  if (ns) g.append(txt(ns[0], ns[1], nowSub, 9, 't-ink2', ns[2], 400));
  satelliteTrail(g, f, placer, main, big);
  const size = big ? 9 : 8.5;
  // Speed changes along the forecast: "+3 km/h" on the line, when and how fast on hover. Observed
  // fixes are left out: a re-analysed fix can move a past position by 100 km and fake a jump.
  // 0.1° positions (about 11 km) make up to about 2 km/h of noise over a 6-hour step and half that over
  // 12 hours: so changes of 3 km/h or more are marked, and 2 km/h where both steps are 12 hours or longer.
  let lastV: number | null = null;
  let lastStepH = 0;
  for (let i = 0; i < path.length; i++) {
    const p = at(path, i);
    const v = p.speedKmh;
    if (v === null || p.observed) continue;
    const stepH = i > 0 ? (p.t - at(path, i - 1).t) / H : 0;
    const prev = lastV;
    const prevStepH = lastStepH;
    lastV = v;
    lastStepH = stepH;
    const min = stepH >= 12 && prevStepH >= 12 ? 2 : 3;
    if (prev === null || Math.abs(v - prev) < min) continue;
    const [x, y] = f.P(p.lat, p.lon);
    if (!f.inside([x, y])) continue;
    const lab = `${v > prev ? '+' : '−'}${Math.abs(v - prev)} km/h`;
    const cls = v > prev ? 'exc' : 'fc';
    labels.push(() => {
      const c = placer.place([[x, y + 13, 'middle'], [x, y - 7, 'middle'], [x + 7, y + 3, 'start'], [x - 7, y + 3, 'end']], lab, 8.5, 600);
      if (!c) return;
      const mark = s('g', { class: 'spd' });
      mark.append(
        s('title', {}, `${dayShort(p.t)} ${hhmm(p.t)}: forward speed ${v} km/h, ${v > prev ? 'up' : 'down'} from ${prev} km/h (forecast)`),
        s('circle', { cx: x, cy: y, r: 2.5, class: `f-${cls} mstroke`, 'stroke-width': 1 }),
        txt(c[0], c[1], lab, 8.5, `t-${cls}`, c[2], 600),
      );
      g.append(mark);
    });
  }
  for (const m of marks) {
    const [x, y] = f.P(m.p.lat, m.p.lon);
    const c = placer.place([[x, y - 11, 'middle'], [x, y + 19, 'middle'], [x + 9, y + 3, 'start'], [x - 9, y + 3, 'end'], [x - 4, y - 11, 'start'], [x + 4, y - 11, 'end'], [x - 4, y + 19, 'start'], [x + 4, y + 19, 'end'], [x, y - 22, 'middle']], m.lab, size, 600);
    if (c) g.append(txt(c[0], c[1], m.lab, size, 't-ink', c[2], 600));
  }
  for (const fn of labels) fn();
  for (const [[x, y], lab] of dayLabels) {
    const c = placer.place([[x, y + 13, 'middle'], [x, y - 7, 'middle']], lab, 8.5, 500);
    if (c) g.append(txt(c[0], c[1], lab, 8.5, 't-ink3', 'middle', 500));
  }
  farStorms(g, f, placer, storms, isl, main);
  atollLabels(g, f, placer, isl, big, [path.map((p) => f.P(p.lat, p.lon)), ...earlier.map((e) => e.points.map((p) => f.P(p.lat, p.lon)))]);
  return svg;
}

// Display names where the island list's own atoll name needs help: Malé's atoll is better known by the capital.
const ATOLL_LABEL: Record<string, string> = { Kaafu: 'Kaafu (Malé)' };

/** Quiet reference labels beside each atoll, placed after every storm label and kept off the tracks, so the storm
 * stays the figure. Most affected atolls first; a phone keeps only the first few. */
function atollLabels(g: SVGGElement, f: Frame, placer: Placer, isl: IslandSummary[], big: boolean, tracks: XY[][]) {
  for (const pts of tracks)
    for (let i = 1; i < pts.length; i++) {
      const [a, b] = [at(pts, i - 1), at(pts, i)];
      const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 4));
      for (let j = 0; j <= n; j++) {
        const x = a[0] + ((b[0] - a[0]) * j) / n;
        const y = a[1] + ((b[1] - a[1]) * j) / n;
        placer.block([x - 2.5, y - 2.5, x + 2.5, y + 2.5]);
      }
    }
  // Malé City is its own unit in the island list but sits inside Kaafu's reef.
  const list = atolls(isl.map((r) => (r.atoll === 'Malé City' ? { ...r, atoll: 'Kaafu' } : r)), (r) => r.maxLevel)
    .sort((a, b) => b.level - a.level || Number(b.name === 'Kaafu') - Number(a.name === 'Kaafu') || b.lat - a.lat)
    .slice(0, big ? undefined : 6);
  const size = big ? 8.5 : 8;
  for (const a of list) {
    const lab = ATOLL_LABEL[a.name] ?? a.name;
    const [x0, y0] = f.P(a.lat + a.ry, a.lon - a.rx);
    const [x1, y1] = f.P(a.lat - a.ry, a.lon + a.rx);
    const cy = (y0 + y1) / 2 + size * 0.35;
    const west: [number, number, Anchor][] = [[x0 - 4, cy, 'end'], [x0 - 4, cy - 9, 'end'], [x0 - 4, cy + 9, 'end']];
    const east: [number, number, Anchor][] = [[x1 + 4, cy, 'start'], [x1 + 4, cy - 9, 'start'], [x1 + 4, cy + 9, 'start']];
    const c = placer.place(a.lon < SPLIT_LON ? [...west, ...east] : [...east, ...west], lab, size, 400);
    if (c) g.append(txt(c[0], c[1], lab, size, 't-ink3 atoll-lab', c[2], 400));
  }
}

/** Category drawn at time t: the point starting that segment. */
function pathNow(path: Pt[], t: number): Pt {
  return pointAt(path, t) ?? at(path, 0);
}

export function stormPathSummary(storms: MapStorm[]): string {
  const st = mainStorm(storms);
  if (!st) return '';
  const path = pathOf(st);
  const now = st.track[0];
  if (!now || !path.length) return '';
  const name = stormName(st);
  const formed = at(path, 0).t;
  const out: string[] = [`${name} formed on ${dayLong(formed)} ${dayDate(formed).split(' ').slice(1).join(' ')}.`];
  // Motion over the last 6 hours of observed track.
  // The agency's stated motion first; a re-analysed fix makes one worked out from positions jump.
  const before = posAt(path, now.t - 6 * H);
  if (st.motionNow) out.push(`It is ${movingText(st)}.`);
  else if (before) {
    const d = km(before, now);
    if (d >= 5) out.push(`It is moving ${compass(before, now)} at ${Math.round(d / 6)} km/h.`);
  }
  const ahead = posAt(path, now.t + 6 * H);
  const parts = [...st.earlier]
    .sort((a, b) => a.baseTime - b.baseTime)
    .map((e) => {
      const exp = posAt(e.points, now.t);
      if (!exp) return null;
      const along = alongKm(now, exp, ahead);
      const d = Math.round(km(now, exp));
      if (d < 15) return `about where the ${when(e.baseTime)} forecast expected it`;
      return Math.abs(along) < d / 2 ? `${d} km to the side of where the ${when(e.baseTime)} forecast expected it` : `${d} km ${along > 0 ? 'behind' : 'ahead of'} where the ${when(e.baseTime)} forecast expected it`;
    })
    .filter((x): x is string => !!x);
  if (parts.length) out.push(`It is ${parts.join(', and ')} now.`);
  // How the forecast direction changed from one forecast to the next.
  const dirs = [...st.earlier]
    .sort((a, b) => a.baseTime - b.baseTime)
    .map((e) => [`${e.agency && e.agency !== st.agency ? `${e.agency} ` : ''}${when(e.baseTime)}`, headings(e.points)])
    .concat([['latest', headings(st.track)]])
    .filter(([, d]) => d);
  if (dirs.length > 1) out.push(`Forecast direction: ${dirs.map(([w, d]) => `${w} ${d}`).join(' → ')}.`);
  return out.join(' ');
}

export function stormPathLegend(storms: MapStorm[]): HTMLElement {
  const st = mainStorm(storms);
  const box = el('div', { class: 'trk-legend' });
  if (!st) return box;
  const path = pathOf(st);
  const name = stormName(st);
  const agency = st.agency ?? 'JTWC';
  const agencies = [...new Set(path.map((p) => p.agency))];
  box.append(
    el(
      'p',
      { class: 'lead' },
      el('strong', {}, `Line colour = ${agencies.join(' and ')} category`),
      `, set by the strongest sustained wind near the storm’s centre (${agencies.map((a) => `${a} ${AVG_MIN[a] ?? 1}-minute average`).join('; ')}). Each labelled point marks a category change and the wind it crossed.`,
      agency !== 'JTWC' && agencies.includes('JTWC') ? ' The path before the latest advisory is JTWC’s best track.' : '',
    ),
  );
  // Each category met along the path, weakest first.
  const seen = new Map<string, Pt>();
  for (const p of path) if (p.code) seen.set(`${p.agency}:${p.code}`, p);
  const cats = [...seen].sort((a, b) => (CAT_RANGE[a[0]]?.[0] ?? 0) - (CAT_RANGE[b[0]]?.[0] ?? 0));
  box.append(
    el(
      'div',
      { class: 'trk-row' },
      ...cats.map(([key, p]) => {
        const r = CAT_RANGE[key];
        const rng = r ? (r[0] === 0 ? `up to ${r[1] ?? ''} km/h` : r[1] === null ? `${r[0]}+ km/h` : `${r[0]}–${r[1]} km/h`) : '';
        return el('span', { class: 'trk-item' }, el('span', { class: `sw ${ptClass(p)}` }), el('span', {}, el('strong', {}, catName(p)), ` ${rng}`));
      }),
    ),
  );
  const cls = ptClass(pathNow(path, at(st.track, 0).t));
  const times = [...st.earlier]
    .sort((a, b) => a.baseTime - b.baseTime)
    .map((e) => `${e.agency && e.agency !== st.agency ? `${e.agency} ` : ''}${when(e.baseTime)}`)
    .join(', ');
  box.append(
    el(
      'div',
      { class: 'trk-row' },
      el('span', { class: 'trk-item' }, el('span', { class: `sw thick ${cls}` }), `Where ${name} has been`),
      el('span', { class: 'trk-item' }, el('span', { class: `sw thin ${cls}` }), 'Where it is forecast to go'),
      st.earlier.length ? el('span', { class: 'trk-item' }, el('span', { class: 'sw dash' }), `Earlier forecasts (${times})`) : null,
      st.earlier.length ? el('span', { class: 'trk-item' }, el('span', { class: 'sw diamond-key' }), 'Where an earlier forecast expected it now') : null,
      el('span', { class: 'trk-item' }, el('span', { class: 'dots' }, ...[0, 1, 2].map(() => el('span', { class: `dotk ${cls}` }))), 'Dots every 6 h: closer together = slower'),
      el('span', { class: 'trk-item' }, el('span', { class: 'sw cone-key' }), 'Cone: where the centre may go'),
    ),
  );
  return box;
}

// ------------------------------------------------------------------ islands map
export function islandsMap(o: { isl: IslandSummary[]; storms: MapStorm[]; times: number[]; hour: number; width: number; phone: boolean; mine: Map<string, string | null>; sat: boolean }): SVGSVGElement {
  const { isl, storms, times, width, phone, mine, sat } = o;
  const big = !phone;
  const t = times[Math.max(0, Math.min(times.length - 1, o.hour))] ?? Date.now() / 1000;
  const lats = isl.map((r) => r.lat);
  const lons = isl.map((r) => r.lon);
  const midLon = lons.length ? (Math.min(...lons) + Math.max(...lons)) / 2 : MALDIVES.lon;
  // The design's scales: about 5.4° of longitude across a phone, 12.6° across the desktop map.
  const span = phone ? 5.4 : 12.6;
  const f = new Frame(width, midLon - span / 2 + 0.05, midLon + span / 2 + 0.05, (lats.length ? Math.min(...lats) : -1) - 0.4, (lats.length ? Math.max(...lats) : 7) + 0.3);
  const { svg, g } = frameSvg(f, 'islmap', `Map of the Maldives: islands coloured by impact level at ${when(t)}, with their worst time windows, and storm tracks with the forecast cone`);
  const placer = new Placer(f);
  // Callouts first: every other label, the graticule's included, has to keep clear of them.
  const callouts = layoutCallouts(f, isl, mine, phone, t, speedChange(mainStorm(storms)));
  for (const c of callouts) placer.block([c.x, c.y, c.x + c.w, c.y + c.h]);
  if (sat) {
    svg.classList.add('sat');
    drawSatellite(g, f);
  }
  drawGrid(g, f, placer);
  drawCoast(g, f, placer);
  drawOutlines(g, f, isl, (r) => r.levels[o.hour] ?? 0);

  const y0 = f.P(0, 0)[1];
  const eq = placer.place([[f.W - 6, y0 - 3, 'end'], [6, y0 + 11, 'start']], 'Equator', 8.5, 400);
  if (eq && y0 > 10 && y0 < f.H - 4) g.append(txt(eq[0], eq[1], 'Equator', 8.5, 't-ink3', eq[2], 400, false));

  const main = mainStorm(storms);
  const mainPath = main ? pathOf(main) : [];
  for (const p of mainPath) {
    const [x, y] = f.P(p.lat, p.lon);
    placer.block([x - 5, y - 5, x + 5, y + 5]);
  }
  const here = main ? posAt(mainPath, t) : null;
  const hereCat = main ? pointAt(mainPath, t) : undefined;
  const head = main ? `${stormName(main)} ${Math.abs(t - Date.now() / 1000) < H ? 'now' : when(t)}` : '';
  const galeNow = main ? galeAt(main.track, t) : null;
  // The storm's own label goes first so nothing else takes its spot; it is drawn last, on top.
  let headAt: [number, number, Anchor] | null = null;
  let subAt: [number, number, Anchor] | null = null;
  if (here && hereCat && f.inside(f.P(here.lat, here.lon), 4)) {
    const [hx, hy] = f.P(here.lat, here.lon);
    placer.block([hx - 11, hy - 11, hx + 11, hy + 11]);
    headAt = placer.place(
      [[hx, hy - 14, 'middle'], [hx, hy + 22, 'middle'], [hx + 13, hy + 4, 'start'], [hx - 13, hy + 4, 'end'], [hx + 13, hy - 10, 'start'], [hx - 13, hy - 10, 'end'], [hx + 13, hy + 18, 'start'], [hx - 13, hy + 18, 'end']],
      head, 11, 600,
    );
    if (headAt) subAt = placer.place([[headAt[0], headAt[1] + 12, headAt[2]], [headAt[0], headAt[1] - 12, headAt[2]]], catName(hereCat), 9, 400);
  }
  if (main) {
    // This map covers the next 72 hours; past that the cone would swallow the atolls.
    const cone = conePath(f, main, mainPath, (main.track[0]?.t ?? 0) + 72 * H);
    if (cone) {
      g.append(s('path', { d: cone.d, class: 'cone' }));
      const cap2 = 'cone: where the centre may go, not storm size';
      const cands = cone.lower.filter((p) => f.inside(p, 20)).map((p): [number, number, Anchor] => [p[0], p[1] + 12, 'middle']);
      const c = placer.place(cands, cap2, 8.5, 400);
      if (c) g.append(txt(c[0], c[1], cap2, 8.5, 't-ink3', 'middle', 400));
    }
    // Gale radius where the forecast centre comes closest to any island.
    const ca = closestApproach(main, mainPath, isl);
    if (ca) {
      const [gx, gy] = f.P(ca.p.lat, ca.p.lon);
      if (ca.galeKm) {
        const gr = f.px(ca.galeKm);
        g.append(s('circle', { cx: gx, cy: gy, r: gr, class: 'gale' }));
        const lab = `gale radius${main.galeSource && main.galeSource !== main.agency ? ` (${main.galeSource})` : ''}, ${when(ca.t)}`;
        const c = placer.place([[gx + gr * 0.72, gy + gr * 0.74 + 10, 'start'], [gx - gr * 0.72, gy + gr * 0.74 + 10, 'end'], [gx, gy + gr + 12, 'middle']], lab, 8.5, 400);
        if (c) g.append(txt(c[0], c[1], lab, 8.5, 't-ink2', c[2], 400));
      }
    }
  }
  // Every storm's path; the far ones are clipped away and get an edge marker instead.
  for (const st of storms) {
    const path = st === main ? mainPath : pathOf(st);
    for (let i = 1; i < path.length; i++) {
      const a = at(path, i - 1);
      const b = at(path, i);
      const [x1, y1] = f.P(a.lat, a.lon);
      const [x2, y2] = f.P(b.lat, b.lon);
      g.append(s('line', { x1, y1, x2, y2, class: `ln-cat ${ptClass(a)}`, 'stroke-width': b.observed ? 2.25 : 1.75, 'stroke-linecap': 'round' }));
    }
    for (const p of path) {
      const xy = f.P(p.lat, p.lon);
      if (!f.inside(xy)) continue;
      g.append(s('circle', { cx: xy[0], cy: xy[1], r: 2.2, class: p.observed ? `f-cat ${ptClass(p)} mstroke` : `pdot ${ptClass(p)}`, 'stroke-width': 1 }));
    }
  }
  if (main) trackLabels(g, f, placer, main, mainPath, isl, big);

  // Leaders under the island dots, so each line ends beneath its dot.
  for (const c of callouts) g.append(c.leader);
  // Islands: lower levels first so the worst sit on top; your places last.
  const lv = (r: IslandSummary) => r.levels[o.hour] ?? 0;
  const order = [...isl].sort((a, b) => Number(mine.has(a.id)) - Number(mine.has(b.id)) || lv(a) - lv(b));
  for (const r of order) {
    const [x, y] = f.P(r.lat, r.lon);
    const yours = mine.has(r.id);
    const l = lv(r);
    const changed = r.prevMaxLevel !== null && r.prevMaxLevel !== r.maxLevel;
    // Unaffected islands stay inside their atoll's outline; a dot each would bury the ones that matter.
    if (l === 0 && !yours && !changed) continue;
    const a = s('a', { href: `/island/${r.id}`, 'data-nav': '' });
    // Size is reserved for your places; the level shows in the colour alone.
    a.append(s('circle', { cx: x, cy: y, r: yours ? 4.5 : l === 0 ? 2.5 : 3, class: `f-lv${l} idot${yours ? ' mine' : ''}` }));
    if (changed) a.append(s('circle', { cx: x, cy: y, r: yours ? 7.5 : 5.5, class: r.maxLevel > (r.prevMaxLevel ?? 0) ? 'ichg up' : 'ichg down' }));
    a.append(s('title', {}, `${r.name}, ${r.atoll}: impact level ${l} at ${when(t)}`));
    g.append(a);
  }

  // The storm at the slider's hour.
  if (main) {
    const p = here;
    const q = hereCat ? current(main, hereCat, t) : undefined;
    if (p && q) {
      const xy = f.P(p.lat, p.lon);
      // Gale-force winds around the centre at the slider's hour, so scrubbing shows the storm grow and shrink.
      const gk = galeNow;
      if (gk) {
        const gr = f.px(gk);
        g.append(s('circle', { cx: xy[0], cy: xy[1], r: gr, class: 'gale now' }));
        // Written along the top of the ring, as maps label a radius: it needs no free spot, so island and
        // track labels can't crowd it out. Clockwise from the left, so it reads upright.
        const id = `gale-arc-${Math.round(t)}`;
        g.append(s('path', { id, d: `M${xy[0] - gr - 3},${xy[1]} A${gr + 3},${gr + 3} 0 0 1 ${xy[0] + gr + 3},${xy[1]}`, fill: 'none' }));
        const src = main.galeSource && main.galeSource !== main.agency ? ` (${main.galeSource})` : '';
        g.append(s('text', { 'font-size': 8.5, class: 't-ink2 mhalo' }, s('textPath', { href: `#${id}`, startOffset: '50%', 'text-anchor': 'middle' }, `gale-force winds out to ${Math.round(gk)} km${src}`)));
      }
      if (f.inside(xy, 4)) {
        g.append(s('circle', { cx: xy[0], cy: xy[1], r: 8, class: `ln-cat ${ptClass(q)} now-ring` }));
        g.append(s('circle', { cx: xy[0], cy: xy[1], r: 4.5, class: `f-cat ${ptClass(q)} mstroke`, 'stroke-width': 1.5 }));
        if (headAt) g.append(txt(headAt[0], headAt[1], head, 11, 't-ink', headAt[2], 600));
        if (subAt) g.append(txt(subAt[0], subAt[1], catName(q), 9, 't-ink2', subAt[2], 400));
      } else {
        const near = nearestIsland(isl, p);
        const a = posAt(mainPath, t - 3 * H);
        const b = posAt(mainPath, t + 3 * H);
        const move = a && b && km(a, b) >= 3 ? `moving ${compass(a, b)}, ${Math.round(km(a, b) / 6)} km/h` : null;
        edgeMarker(g, f, placer, xy, ptClass(q), [`${head}${near ? `, ${Math.round(near.km).toLocaleString('en')} km ${compass(near.r, p)} of ${near.r.name}` : ''}`, move]);
      }
    }
  }
  if (main && Math.abs(t - Date.now() / 1000) < H) satelliteTrail(g, f, placer, main, big);
  farStorms(g, f, placer, storms, isl, main);

  for (const c of callouts) g.append(c.node);
  return svg;
}

/**
 * The live tracker: CIMSS satellite fixes newer than the official position, as a dotted trail from it to
 * the newest fix (every 30 minutes, between IMD's 3-hourly bulletins). Unofficial, so drawn apart from the
 * track and labelled as such; its wind is a number only and never sets a category or a speed.
 */
function satelliteTrail(g: SVGGElement, f: Frame, placer: Placer, st: MapStorm, big: boolean): void {
  const from = st.track[0];
  const nowS = Date.now() / 1000;
  const fixes = (st.satellite?.points ?? []).filter((p) => from && p.t > from.t && p.t <= nowS && nowS - p.t < 6 * H);
  const last = fixes[fixes.length - 1];
  if (!from || !last) return;
  const pts = [from, ...fixes].map((p) => f.P(p.lat, p.lon));
  g.append(s('polyline', { points: pts.map(([x, y]) => `${x},${y}`).join(' '), class: 'sat-trail' }));
  for (const [x, y] of pts.slice(1, -1)) g.append(s('circle', { cx: x, cy: y, r: 1.5, class: 'sat-dot' }));
  const [x, y] = at(pts, pts.length - 1);
  if (!f.inside([x, y], 4)) return;
  g.append(s('circle', { cx: x, cy: y, r: 4, class: 'sat-fix' }, s('title', {}, `CIMSS satellite estimate at ${hhmm(last.t)}: centre ${last.lat.toFixed(1)}°, ${last.lon.toFixed(1)}°E${last.windKmh ? `, ${last.windKmh} km/h (1-minute wind)` : ''}. Unofficial.`)));
  const lab = `Satellite ${hhmm(last.t)}${last.windKmh ? ` · ${last.windKmh} km/h` : ''}`;
  const sub = big ? 'CIMSS estimate, unofficial' : 'unofficial';
  const c = placer.place([[x, y - 9, 'middle'], [x + 8, y + 3, 'start'], [x - 8, y + 3, 'end'], [x, y + 16, 'middle']], lab, 9, 600);
  if (!c) return;
  g.append(txt(c[0], c[1], lab, 9, 't-ink', c[2], 600));
  const c2 = placer.place([[c[0], c[1] + 11, c[2]], [c[0], c[1] - 11, c[2]]], sub, 8.5, 400);
  if (c2) g.append(txt(c2[0], c2[1], sub, 8.5, 't-ink3', c2[2], 400));
}

function closestApproach(st: MapStorm, path: Pt[], isl: IslandSummary[]): { t: number; p: LL; km: number; island: IslandSummary; galeKm: number | null } | null {
  const start = st.track[0]?.t;
  const end = st.track[st.track.length - 1]?.t;
  if (start === undefined || end === undefined || !isl.length) return null;
  let best: { t: number; p: LL; km: number; island: IslandSummary } | null = null;
  for (let t = start; t <= end; t += H) {
    const p = posAt(path, t);
    const n = p && nearestIsland(isl, p);
    if (p && n && (!best || n.km < best.km)) best = { t, p, km: n.km, island: n.r };
  }
  if (!best) return null;
  // Gale radius between the advisory points either side.
  const tr = st.track;
  let gale: number | null = null;
  for (let i = 1; i < tr.length; i++) {
    const a = at(tr, i - 1);
    const b = at(tr, i);
    if (best.t >= a.t && best.t <= b.t && a.galeKm !== null && b.galeKm !== null) gale = a.galeKm + ((b.galeKm - a.galeKm) * (best.t - a.t)) / (b.t - a.t || 1);
  }
  return { ...best, galeKm: gale };
}

function trackLabels(g: SVGGElement, f: Frame, placer: Placer, st: MapStorm, path: Pt[], isl: IslandSummary[], big: boolean) {
  const ca = closestApproach(st, path, isl);
  // Each label with shorter fallbacks for crowded spots.
  const items: { p: LL; labs: string[] }[] = [];
  if (ca) items.push({ p: ca.p, labs: [`${when(ca.t)} · closest, ${Math.round(ca.km)} km from ${ca.island.name}`, `${when(ca.t)} · closest`, 'closest'] });
  path.forEach((p, i) => {
    const prev = path[i - 1];
    if (!prev || !p.code || prev.agency !== p.agency || prev.code === p.code) return;
    if (!p.observed) items.push({ p, labs: [`${when(p.t)} · ${catName(p)}`, catShort(p)] });
    else if (big) items.push({ p, labs: [`Became ${catName(p)}, ${dayDate(p.t).split(' ').slice(1).join(' ')} ${hhmm(p.t)}`, catShort(p)] });
  });
  for (const it of items) {
    const [x, y] = f.P(it.p.lat, it.p.lon);
    if (!f.inside([x, y])) continue;
    const cands: [number, number, Anchor][] = [[x, y + 15, 'middle'], [x, y - 9, 'middle'], [x + 8, y + 3, 'start'], [x - 8, y + 3, 'end'], [x, y + 27, 'middle'], [x, y - 21, 'middle']];
    for (const lab of it.labs) {
      const c = placer.place(cands, lab, 8.5, 400);
      if (c) {
        g.append(txt(c[0], c[1], lab, 8.5, 't-ink2', c[2], 400));
        break;
      }
    }
  }
}

/** "Fri 05:00–13:00", or "Thu 19:00–Fri 09:00" across midnight. */
function span(a: number, b: number): string {
  return dayShort(a) === dayShort(b) && b - a < 86400 ? `${when(a)}–${hhmm(b)}` : `${when(a)}–${when(b)}`;
}

interface Callout {
  x: number;
  y: number;
  w: number;
  h: number;
  leader: SVGElement;
  node: SVGElement;
}

/** "Kaani 16 → 12 km/h": forward speed in the latest forecast against the one before, when both exist and differ.
 * Shown beside a timing shift as a fact; the app never claims it is the cause. */
function speedChange(st: MapStorm | undefined): string {
  const v = (p: readonly { t: number; lat: number; lon: number }[]) => {
    const a = p[0];
    const b = p[1];
    return a && b && b.t > a.t ? Math.round(km(a, b) / ((b.t - a.t) / H)) : null;
  };
  const now = st ? v(st.track) : null;
  // The newest earlier forecast from the same agency: another agency's speeds aren't comparable.
  const prev = st?.earlier.find((e) => (e.agency ?? st.agency) === st.agency);
  const then = prev ? v(prev.points) : null;
  return st && now !== null && then !== null && now !== then ? `${stormName(st)} ${then} → ${now} km/h` : '';
}

/** Where the slider's time sits against the worst window: "in 31 h", "now", or "ended 5 h ago" (words, not a
 *  bare "−5 h", which reads like the forecast-shift label beside it). */
function untilWorst(r: IslandSummary, t: number): string {
  if (!r.worst) return '';
  if (t >= r.worst.start && t <= r.worst.end + H) return 'now';
  if (t < r.worst.start) return `in ${Math.round((r.worst.start - t) / H)} h`;
  return `ended ${Math.round((t - r.worst.end) / H)} h ago`;
}

/** Callouts in a column either side of the atoll chain, each joined to its island by a hairline leader.
 * Plain text on a halo, not boxes: the map stays the figure and the labels read as annotation. */
function layoutCallouts(f: Frame, isl: IslandSummary[], mine: Map<string, string | null>, phone: boolean, t: number, speed: string): Callout[] {
  const big = !phone;
  const want = isl
    .filter((r) => mine.has(r.id) || r.maxLevel >= (phone ? 4 : 3))
    .sort((a, b) => Number(mine.has(b.id)) - Number(mine.has(a.id)) || b.maxLevel - a.maxLevel || (a.worst?.start ?? Infinity) - (b.worst?.start ?? Infinity))
    .slice(0, phone ? 14 : 24);
  const bh = big ? 28 : 26;
  const gap = big ? 34 : 30;
  const perSide = Math.max(1, Math.floor((f.H - 24) / gap));
  const colL = f.P(0, 72.62)[0] - (big ? 30 : 8);
  const colR = f.P(0, 73.85)[0] + (big ? 30 : 8);
  const fs1 = big ? 11.5 : 10.5;
  const fs2 = big ? 10 : 9.5;
  const cw = big ? 13 : 12;
  const ch = big ? 11 : 10;
  const out: Callout[] = [];
  for (const left of [true, false]) {
    const side = want
      .filter((r) => (r.lon < SPLIT_LON) === left)
      .slice(0, perSide)
      .map((r) => ({ r, iy: f.P(r.lat, r.lon)[1], ly: f.P(r.lat, r.lon)[1] }))
      .sort((a, b) => a.iy - b.iy);
    side.forEach((it, k) => {
      it.ly = Math.max(it.ly, bh / 2 + 6, k ? at(side, k - 1).ly + gap : 0);
    });
    const last = side[side.length - 1];
    const over = last ? last.ly + bh / 2 + 6 - f.H : 0;
    if (over > 0)
      for (let k = side.length - 1; k >= 0; k--) {
        at(side, k).ly -= over;
        if (k && at(side, k).ly - at(side, k - 1).ly >= gap) break;
      }
    for (const { r, ly } of side) {
      const [ix, iy] = f.P(r.lat, r.lon);
      const label = mine.get(r.id);
      // A place label that is just the island's short name replaces it; a person's name is added.
      const name = !label || label === r.name ? r.name : r.name.includes(label) ? label : `${r.name} · ${label}`;
      const prev = r.prevMaxLevel;
      const worse = prev !== null && r.maxLevel > prev;
      // Worse or better than the previous forecast, in words a glance can take in.
      const chg = prev !== null && prev !== r.maxLevel ? `${worse ? '↑' : '↓'} was ${prev}` : '';
      const win = r.worst ? span(r.worst.start, r.worst.end + H) : 'No threshold exceeded';
      const shift = r.worst && r.prevWorstStart ? Math.round((r.worst.start - r.prevWorstStart) / H) : 0;
      const until = untilWorst(r, t);
      const shiftTxt = big && shift ? `${shift > 0 ? '+' : '−'}${Math.abs(shift)} h${speed ? ` · ${speed}` : ''}` : '';
      const parts: [string, string, number][] = [];
      if (chg) parts.push([chg, worse ? 't-exc' : 't-fc', 600]);
      parts.push([win, r.maxLevel >= 3 ? 't-exc' : 't-ink2', 400]);
      if (until) parts.push([until, 't-ink', 500]);
      if (shiftTxt) parts.push([shiftTxt, 't-fc', 400]);
      // Measured only to keep the column inside the frame and to reserve its space; the browser sets the text itself.
      const tw = Math.max(textW(name, fs1, 600), textW(parts.map((p) => p[0]).join(' · '), fs2, 500) + 3 * parts.length);
      const w = 2 + cw + 5 + tw;
      // The chip sits against the leader, the text runs away from the chain.
      const ax = left ? Math.max(colL, 4 + w) : Math.min(colR, f.W - 4 - w);
      const dir = left ? -1 : 1;
      const cyc = ly - 2 - fs1 * 0.36;
      const tx = ax + dir * (2 + cw + 5);
      const anchor: Anchor = left ? 'end' : 'start';
      const leader = s('path', { d: `M${f1(ix)},${f1(iy)} L${f1(ax - dir * 6)},${f1(cyc)} L${f1(ax)},${f1(cyc)}`, class: 'leader' });
      const a = s('a', { href: `/island/${r.id}`, 'data-nav': '', class: 'callout-link' });
      const chipX = left ? ax - 2 - cw : ax + 2;
      const details = s('text', { x: tx, y: ly + (big ? 11 : 10), 'font-size': fs2, 'text-anchor': anchor, class: 't-ink2 mhalo' });
      parts.forEach(([str, cls, weight], k) => {
        if (k) details.append(s('tspan', { dx: 4, class: 't-ink3', 'font-weight': 400 }, '·'));
        details.append(s('tspan', { dx: k ? 4 : 0, class: cls, 'font-weight': weight }, str));
      });
      a.append(
        s('rect', { x: chipX, y: cyc - ch / 2, width: cw, height: ch, rx: 2.5, class: `f-lv${r.maxLevel} chip` }),
        txt(chipX + cw / 2, cyc + 3, String(r.maxLevel), big ? 8.5 : 8, `t-lvt${r.maxLevel}`, 'middle', 600, false),
        txt(tx, ly - 2, name, fs1, 't-ink cname', anchor, 600),
        details,
      );
      const shiftWords = shift ? `, ${Math.abs(shift)} h ${shift > 0 ? 'later' : 'earlier'} than the previous forecast${speed ? ` (${speed})` : ''}` : '';
      a.append(s('title', {}, `${r.name}, ${r.atoll}: impact level ${r.maxLevel}${chg ? ` (${worse ? 'worse' : 'better'} than the previous forecast: was ${prev ?? ''})` : ''}; worst ${win}${until ? ` (${until})` : ''}${shiftWords}`));
      out.push({ x: left ? ax - w : ax, y: ly - bh / 2, w, h: bh, leader, node: a });
    }
  }
  return out;
}
