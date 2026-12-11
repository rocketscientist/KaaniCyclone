// The island graph, drawn as SVG on one shared time axis (Maldives time). Geometry follows the
// design's chart.py. Colours come from CSS classes so light and dark follow the system setting.
import { s, H, hh, dayDate, dayShort, when, hourOfDay, r1, num, catClass, type IslandData, type Score, type StormView } from './lib.ts';

type V = (number | null)[];
type Pt = [number, number];
type Dot = (i: number) => [number, number, string] | null;

const f = r1;
const GHOST = '4 3';
const EARLIER_OPACITY = [1, 0.72, 0.45, 0.28];

function smooth(pts: Pt[]): string {
  if (!pts.length) return '';
  let d = `M${f(pts[0]![0])},${f(pts[0]![1])}`;
  for (let k = 0; k < pts.length - 1; k++) {
    const p0 = pts[k > 0 ? k - 1 : k]!;
    const p1 = pts[k]!;
    const p2 = pts[k + 1]!;
    const p3 = pts[k + 2 < pts.length ? k + 2 : k + 1]!;
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
    d += ` C${f(c1[0]!)},${f(c1[1]!)} ${f(c2[0]!)},${f(c2[1]!)} ${f(p2[0])},${f(p2[1])}`;
  }
  return d;
}

export interface ChartOptions {
  width: number;
  layer: 'decision' | 'analysis';
  allSources: boolean;
  /** Which earlier forecast is the dashed comparison (index into issues). */
  compare: number;
  scores?: Score[];
  onScrub?: (i: number) => void;
}

let uid = 0;

export class Chart {
  d: IslandData;
  o: ChartOptions;
  out: SVGElement[] = [];
  under: SVGElement[] = [];
  dots: Dot[] = [];
  y = 0;
  topY = 0;
  bandY: number | null = null;
  W: number;
  PW: number;
  i0 = 0;
  i1: number;
  pxh: number;
  nowI: number;
  id = `c${++uid}`;
  storm: StormView | null;

  constructor(d: IslandData, o: ChartOptions) {
    this.d = d;
    this.o = o;
    this.W = o.width;
    this.PW = o.width - 30;
    this.i1 = d.times.length - 1;
    this.pxh = this.PW / (this.i1 - this.i0);
    this.nowI = this.ti(d.generatedAt);
    // The storm that matters here is the one that comes closest.
    this.storm = [...d.storms].sort((a, b) => (a.closest?.km ?? 1e9) - (b.closest?.km ?? 1e9))[0] ?? null;
  }

  // ------------------------------------------------------------------ helpers
  X = (i: number) => (i - this.i0) * this.pxh;
  ti = (t: number) => (t - this.d.times[0]!) / H;
  inwin = (i: number) => i >= this.i0 && i <= this.i1;
  label = (i: number) => when(this.d.times[0]! + Math.round(i) * H, this.d.generatedAt);

  text(x: number, y: number, str: string, size = 10, cls = 'ink3', anchor: 'start' | 'middle' | 'end' = 'start', weight = 400, halo = true, auto = true) {
    if (auto) {
      const w = str.length * size * 0.53;
      if (anchor === 'start' && x + w > this.PW) [anchor, x] = ['end', Math.min(x, this.PW)];
      else if (anchor === 'end' && x - w < 0) [anchor, x] = ['start', Math.max(x, 0)];
      else if (anchor === 'middle') x = Math.min(Math.max(x, w / 2), this.PW - w / 2);
    }
    const t = s('text', { x, y, 'font-size': size, 'font-weight': weight, 'text-anchor': anchor, class: `t-${cls}${halo ? ' halo' : ''}` }, str);
    this.out.push(t);
    return t;
  }

  /** Wrapped note across the plot width, optionally led by a bold word. */
  note(str: string, cls = 'ink3', size = 9.5, bold?: string) {
    const perLine = Math.max(20, Math.floor(this.W / (size * 0.52)));
    const words = (bold ? `${bold} ${str}` : str).split(' ');
    const lines: string[] = [];
    let cur = '';
    for (const w of words) {
      if ((cur + ' ' + w).trim().length > perLine) {
        lines.push(cur.trim());
        cur = w;
      } else cur += ' ' + w;
    }
    if (cur.trim()) lines.push(cur.trim());
    lines.forEach((line, k) => {
      const t = s('text', { x: 0, y: this.y + 10 + k * (size + 4), 'font-size': size, class: `t-${cls}` });
      if (k === 0 && bold) {
        t.append(s('tspan', { 'font-weight': 650, class: 't-ink' }, bold), line.slice(bold.length));
      } else t.append(line);
      this.out.push(t);
    });
    this.y += lines.length * (size + 4) + 6;
  }

  title(str: string, unit = '', note?: string) {
    const t = s('text', { x: 0, y: this.y + 11, 'font-size': 11.5, 'font-weight': 600, class: 't-ink2' }, str);
    if (unit) t.append(s('tspan', { 'font-weight': 400, class: 't-ink3' }, ` ${unit}`));
    this.out.push(t);
    if (note) {
      // On a narrow chart the note gets its own line rather than running into the title.
      const own = (str.length + unit.length) * 11.5 * 0.53 + note.length * 10 * 0.53 + 16 > this.W;
      if (own) this.y += 15;
      this.out.push(s('text', { x: this.W, y: this.y + 11, 'font-size': 10, 'font-weight': 500, 'text-anchor': 'end', class: 't-fc' }, note));
    }
    this.y += 19;
  }

  line(pts: Pt[], cls: string, sw = 1.5, dash?: string, op = 1) {
    if (pts.length < 2) return;
    const a: Record<string, string | number> = { d: smooth(pts), class: `ln ${cls}`, 'stroke-width': sw };
    if (dash) a['stroke-dasharray'] = dash;
    if (op !== 1) a['stroke-opacity'] = op;
    this.out.push(s('path', a));
  }

  /** Points of a series between hour indexes, split where values are missing. */
  segs(v: V, Y: (x: number) => number, from = this.i0, to = this.i1, dx = 0): Pt[][] {
    const out: Pt[][] = [];
    let cur: Pt[] = [];
    for (let i = Math.max(0, Math.ceil(from)); i <= Math.min(v.length - 1, Math.floor(to)); i++) {
      const x = v[i];
      if (x === null || x === undefined || Number.isNaN(x)) {
        if (cur.length) out.push(cur);
        cur = [];
      } else cur.push([this.X(i + dx), Y(x)]);
    }
    if (cur.length) out.push(cur);
    return out;
  }

  series(v: V, Y: (x: number) => number, cls: string, sw = 2, dash?: string, op = 1, from = this.i0, to = this.i1) {
    for (const p of this.segs(v, Y, from, to)) this.line(p, cls, sw, dash, op);
  }

  /** Measured points (irregular times) as a line. */
  measured(pts: { t: number; v: number }[], Y: (x: number) => number, cls = 'obs', sw = 2, op = 1) {
    const p = pts.map((q) => [this.X(this.ti(q.t)), Y(q.v)] as Pt).filter((q) => q[0] >= 0 && q[0] <= this.PW);
    this.line(p, cls, sw, undefined, op);
    return p;
  }

  gradientFill(pts: Pt[], bottom: number, opacity = 0.28) {
    if (pts.length < 2) return;
    const gid = `${this.id}g${this.out.length}`;
    const grad = s('linearGradient', { id: gid, x1: 0, x2: 0, y1: 0, y2: 1 }, s('stop', { offset: 0, class: 'stop-fc', 'stop-opacity': opacity }), s('stop', { offset: 1, class: 'stop-fc', 'stop-opacity': 0 }));
    this.out.push(s('defs', {}, grad));
    this.out.push(s('path', { d: `${smooth(pts)} L${f(pts[pts.length - 1]![0])},${f(bottom)} L${f(pts[0]![0])},${f(bottom)} Z`, fill: `url(#${gid})` }));
  }

  /** Shade hours where pred holds (threshold crossed). */
  shade(v: (number | null)[], pred: (x: number) => boolean, y0: number, h: number, label?: string, off = -0.5) {
    let a = -1;
    const flush = (b: number) => {
      const xa = this.X(Math.max(a + off, this.i0));
      const xb = this.X(Math.min(b + off, this.i1));
      if (xb > xa) {
        this.out.push(s('rect', { x: xa, y: y0, width: xb - xa, height: h, class: 'f-exc', 'fill-opacity': 0.1 }));
        if (label && xb - xa > 30) this.text(xa + 3, y0 + 9, label, 8.5, 'exc', 'start', 600, true, false);
      }
    };
    for (let i = 0; i <= v.length; i++) {
      const x = v[i];
      const on = i < v.length && x !== null && x !== undefined && pred(x);
      if (on && a < 0) a = i;
      if (!on && a >= 0) {
        flush(i);
        a = -1;
      }
    }
  }

  hline(y: number, cls = 'thr', dash = '1.5 3', sw = 0.75) {
    this.out.push(s('line', { x1: 0, x2: this.PW, y1: y, y2: y, class: `ln ${cls}`, 'stroke-width': sw, 'stroke-dasharray': dash }));
  }

  issueLabel(k: number) {
    const i = this.d.issues[k];
    return i ? `Forecast ${when(i.asOf, this.d.generatedAt)}` : '';
  }

  /** The earlier forecast being compared, as a dashed line. */
  runs(get: (k: number) => V, Y: (x: number) => number, dx = 0) {
    const k = this.o.compare;
    if (!this.d.issues[k]) return;
    for (const p of this.segs(get(k), Y, Math.floor(this.nowI), this.i1, dx)) this.line(p, 'fc', 1.25, GHOST, 0.75);
  }

  // ------------------------------------------------------------------ legend + header
  legend() {
    const wide = this.W > 600;
    const cols = wide ? 4 : 2;
    const cw = this.W / cols;
    const items: { kind: 'line' | 'dash' | 'runs' | 'box'; cls: string; label: string }[] = [
      { kind: 'line', cls: 'obs', label: 'Measured' },
      { kind: 'line', cls: 'fc', label: this.issueLabel(0) || 'Forecast' },
      { kind: 'box', cls: 'exc', label: 'Threshold crossed' },
    ];
    if (this.o.layer === 'analysis') items.push({ kind: 'runs', cls: 'fc', label: 'Earlier forecasts' });
    else if (this.d.issues[this.o.compare]) items.push({ kind: 'dash', cls: 'fc', label: this.issueLabel(this.o.compare) });
    items.forEach((it, k) => {
      const x = (k % cols) * cw;
      const y = this.y + 8 + Math.floor(k / cols) * 16;
      if (it.kind === 'runs') {
        [3, 2, 1].forEach((q, j) => this.out.push(s('line', { x1: x, x2: x + 18, y1: y - 4 + j * 4, y2: y - 4 + j * 4, class: 'ln fc', 'stroke-width': 1.5, 'stroke-dasharray': GHOST, 'stroke-opacity': EARLIER_OPACITY[q]! })));
      } else if (it.kind === 'box') {
        this.out.push(s('rect', { x, y: y - 6, width: 18, height: 12, rx: 2, class: 'f-exc', 'fill-opacity': 0.14 }), s('rect', { x: x + 7, y: y - 4, width: 4, height: 10, rx: 1, class: 'f-exc' }));
      } else {
        const a: Record<string, string | number> = { x1: x, x2: x + 18, y1: y, y2: y, class: `ln ${it.cls}`, 'stroke-width': 2 };
        if (it.kind === 'dash') Object.assign(a, { 'stroke-dasharray': GHOST, 'stroke-opacity': 0.8 });
        this.out.push(s('line', a));
      }
      this.text(x + 24, y + 3.5, it.label, 10, 'ink2', 'start', 400, false, false);
    });
    this.y += 8 + Math.ceil(items.length / cols) * 16 + 8;
  }

  header() {
    const d = this.d;
    const worst = d.impact.worst;
    if (worst) {
      const a = this.ti(worst.start);
      const b = this.ti(worst.end) + 1;
      if (this.inwin(a) || this.inwin(b)) {
        const xa = this.X(Math.max(a, this.i0));
        const xb = this.X(Math.min(b, this.i1));
        this.text((xa + xb) / 2, this.y + 11, `Worst at ${d.island.name} · ${dayShort(worst.start)} ${hh(worst.start)}:00–${hh(worst.end + H)}:00`, 11, 'exc', 'middle', 650);
        const by = this.y + 17;
        this.out.push(s('path', { d: `M${f(xa)},${f(by + 6)} V${f(by)} H${f(xb)} V${f(by + 6)}`, class: 'ln exc', 'stroke-width': 1.5 }));
        const r = d.impact.range;
        if (r) {
          const ra = this.X(Math.max(this.ti(r.start), this.i0));
          const rb = this.X(Math.min(this.ti(r.end) + 1, this.i1));
          for (const [x1, x2] of [[ra, xa], [xb, rb]] as const) if (x2 > x1) this.out.push(s('line', { x1, x2, y1: by, y2: by, class: 'ln exc', 'stroke-width': 1, 'stroke-dasharray': '1.5 2' }));
          for (const x of [ra, rb]) this.out.push(s('line', { x1: x, x2: x, y1: by - 3, y2: by + 3, class: 'ln exc', 'stroke-width': 1 }));
        }
        this.y += 22;
        this.note(timingNote(d), 'ink', 9.5, 'Timing:');
      }
    }
    this.topY = this.y;
    // Day names centred in each day.
    for (let i = 0; i < this.i1; i += 24) {
      const st = Math.max(i, this.i0);
      const en = Math.min(i + 24, this.i1);
      if (en - st < 3) continue;
      const t = d.times[i]!;
      const w = this.X(en) - this.X(st);
      // Always the date: "Tue 8 Dec", or "Tue 8" / "8" when the day is narrow.
      const full = dayDate(t);
      const short = full.split(' ').slice(0, 2).join(' ');
      const lab = w > full.length * 6.2 + 8 ? full : w > short.length * 6.2 + 4 ? short : full.split(' ')[1]!;
      this.text((this.X(st) + this.X(en)) / 2, this.y + 11, lab, 11, 'ink', 'middle', 600, false, false);
    }
    // Night bar: 18:00 to 06:00 (near the equator sunset and sunrise barely move through the year).
    const ny = this.y + 17;
    this.out.push(s('rect', { x: 0, y: ny, width: this.PW, height: 5, rx: 2.5, class: 'f-grid' }));
    let a = -1;
    for (let i = 0; i <= this.i1; i++) {
      const h = hourOfDay(d.times[i]!);
      const night = h >= 18 || h < 6;
      if (night && a < 0) a = i;
      if ((!night || i === this.i1) && a >= 0) {
        const b = night ? i : i;
        if (b > a) this.out.push(s('rect', { x: this.X(a), y: ny, width: this.X(b) - this.X(a), height: 5, rx: 2.5, class: 'f-night' }));
        a = -1;
      }
    }
    this.text(this.PW + 4, ny + 5, 'night', 8.5, 'ink3', 'start', 400, false, false);
    // MMS alert band: always shown, so its absence is stated too.
    const ay = ny + 9;
    const al = d.topAlert;
    if (al) {
      const from = al.onset ?? al.sent;
      const a0 = Math.max(this.ti(from), this.i0);
      const a1 = al.expires ? Math.min(this.ti(al.expires), this.i1) : this.i1;
      if (a1 > a0) {
        let fill = '';
        if (!al.expires) {
          const gid = `${this.id}al`;
          this.out.push(s('defs', {}, s('linearGradient', { id: gid, x1: 0, x2: 1, y1: 0, y2: 0 }, s('stop', { offset: 0, class: `stop-mms-${al.level}` }), s('stop', { offset: 0.75, class: `stop-mms-${al.level}` }), s('stop', { offset: 1, class: `stop-mms-${al.level}`, 'stop-opacity': 0.1 }))));
          fill = `url(#${gid})`;
        }
        const r = s('rect', { x: this.X(a0), y: ay, width: this.X(a1) - this.X(a0), height: 6, rx: 3, class: `f-mms-${al.level} mms-band` });
        if (fill) r.setAttribute('fill', fill);
        this.out.push(r);
      }
      const span = al.expires ? `${when(from, d.generatedAt)} to ${when(al.expires, d.generatedAt)}` : `from ${when(from, d.generatedAt)}, no end given`;
      this.text(this.X(a0) + 2, ay + 18, `MMS ${al.level} alert, ${span}`, 9, 'ink2', 'start', 500, true, false);
    } else {
      this.text(0, ay + 18, `No MMS alert in force for ${d.island.atoll}`, 9, 'ink2', 'start', 500, true, false);
    }
    this.text(this.PW + 4, ay + 6, 'MMS', 8.5, 'ink3', 'start', 400, false, false);
    this.y = ay + 26;
  }

  // ------------------------------------------------------------------ decision panels
  chance() {
    const d = this.d;
    const n = Math.max(0, ...d.blend.wind.n);
    this.title(`Chance of crossing each threshold at ${d.island.name}`);
    this.note(`From the spread of the ${n} forecast models in the blend. Darker means more likely.`, 'ink3', 9);
    const boats = d.blend.wind.chanceBoats.map((w, i) => Math.max(w ?? 0, d.blend.waves.chanceBoats[i] ?? 0));
    const rows: [string, V][] = [
      ['Gale, 63 km/h or more', d.blend.wind.chance63],
      ['Heavy rain, MMS level 1 or more', d.rain?.chanceAny ?? []],
      ['Unsafe for boats (wind 40 km/h or waves 2.5 m)', boats],
      ['Long swell at high tide (yes or no)', d.blend.swellFlood],
    ];
    const from = Math.floor(this.nowI);
    for (const [name, P] of rows) {
      this.text(0, this.y + 9, name, 10, 'ink2', 'start', 500, false, false);
      const by = this.y + 13;
      this.out.push(s('rect', { x: 0, y: by, width: this.PW, height: 9, rx: 2, class: 'f-grid' }));
      let best = -1;
      for (let i = Math.max(from, this.i0); i < this.i1; i++) {
        const p = P[i] ?? 0;
        if (p > (best >= 0 ? (P[best] ?? 0) : 0)) best = i;
        if (p < 0.05) continue;
        this.out.push(s('rect', { x: this.X(i), y: by, width: this.pxh + 0.3, height: 9, class: 'f-exc', 'fill-opacity': 0.12 + 0.88 * p }));
      }
      // Keep the peak label clear of the row's own name.
      if (best >= 0 && (P[best] ?? 0) >= 0.05) this.text(Math.max(this.X(best) + 2, name.length * 10 * 0.53 + 10), by - 2, `${Math.round(100 * (P[best] ?? 0))}% · ${this.label(best)}`, 9, 'ink', 'start', 650);
      this.y += 28;
    }
    const kx = this.PW - 110;
    [0.1, 0.3, 0.5, 0.7, 0.9].forEach((p, k) => this.out.push(s('rect', { x: kx + k * 16, y: this.y + 1, width: 15, height: 7, class: 'f-exc', 'fill-opacity': 0.12 + 0.88 * p })));
    this.text(kx - 4, this.y + 8, '10%', 8.5, 'ink3', 'end', 400, false, false);
    this.text(kx + 82, this.y + 8, '90%', 8.5, 'ink3', 'start', 400, false, false);
    this.y += 22;
  }

  wind() {
    const d = this.d;
    const b = d.blend;
    this.title('Wind', 'km/h · 10-min mean at 10 m');
    const y0 = this.y;
    const h = 132;
    const top = Math.max(70, ...[...b.wind.p90, ...b.gust.median].map((v) => v ?? 0), ...(d.measured?.gust ?? []).map((g) => g.v));
    const vmax = Math.ceil((top * 1.1) / 10) * 10;
    const Y = (v: number) => y0 + h - (Math.min(v, vmax) / vmax) * h;
    const from = Math.floor(this.nowI);
    this.shade(b.wind.median.map((v, i) => (i >= from ? v : null)), (v) => v >= 50, y0, h, '≥ 50');
    for (const [v, lab, code] of [[50, 'near gale', 'dd'], [63, 'gale', 'cs'], [90, 'storm', 'scs'], [118, 'hurricane force', 'vscs']] as const) {
      if (v > vmax) continue;
      this.hline(Y(v));
      this.out.push(s('rect', { x: this.PW - 1, y: Y(v) - 1.5, width: 8, height: 3, rx: 1.5, class: `f-cat cat-${code}` }));
      this.text(this.PW - 4, Y(v) - 2.5, `${v} · ${lab}`, 8.5, 'ink3', 'end');
    }
    for (let v = 0; v <= vmax; v += vmax > 100 ? 40 : 20) this.text(this.PW + 5, Y(v) + 3, String(v), 9.5, 'ink3', 'start', 400, false, false);
    if (!this.o.allSources) {
      const hi: Pt[] = [];
      const lo: Pt[] = [];
      for (let i = this.i0; i <= this.i1; i++) {
        const p10 = b.wind.p10[i];
        const p90 = b.wind.p90[i];
        if (p10 === null || p10 === undefined || p90 === null || p90 === undefined) continue;
        hi.push([this.X(i), Y(p90)]);
        lo.push([this.X(i), Y(Math.max(p10, 0))]);
      }
      if (hi.length > 1) {
        this.out.push(s('path', { d: `${smooth(hi)} L${smooth(lo.reverse()).slice(1)} Z`, class: 'f-fc', 'fill-opacity': 0.14 }));
        const mid = hi[Math.floor(hi.length * 0.6)];
        if (mid) this.text(mid[0], mid[1] - 4, '10–90%', 8.5, 'fc', 'middle', 600);
      }
      this.runs((k) => d.issues[k]!.wind, Y);
    } else {
      d.models.forEach((m, k) => {
        const cls = m.tier.tier === 'demoted' ? 'grey' : `m${(k % 6) + 1}`;
        const dash = m.tier.tier === 'trusted' ? undefined : m.tier.tier === 'unproven' ? '5 3' : '0.5 3';
        this.series(m.wind, Y, cls, m.tier.tier === 'demoted' ? 1.5 : 1.1, dash, 1, this.i0);
      });
    }
    // The lines run from the start of the chart, so the past hours show what the models gave beside
    // what was measured; peaks, thresholds and chances are about what is coming, from now on.
    this.series(b.gust.median, Y, 'fc', 1, undefined, 0.55, this.i0);
    if (d.measured) this.measured(d.measured.gust, Y, 'obs', 1, 0.45);
    const wf = this.segs(b.wind.median, Y, this.i0);
    for (const p of wf) {
      this.gradientFill(p, y0 + h);
      this.line(p, 'fc', this.o.allSources ? 2.25 : 2);
    }
    if (d.measured) {
      const mp = this.measured(d.measured.wind, Y);
      const last = mp[mp.length - 1];
      if (last) this.text(last[0] - 3, last[1] - 6, 'measured', 9, 'ink2', 'end', 500);
    }
    const pk = argmaxFrom(b.wind.median, from);
    if (pk >= 0) {
      const g = b.gust.median[pk];
      this.text(this.X(pk) + 8, Y(b.wind.median[pk]!) + 14, `wind ${num(b.wind.median[pk])}`, 9.5, 'fc', 'start', 650);
      if (g !== null && g !== undefined) this.text(this.X(pk), Y(g) - 6, `gust ${num(g)}`, 9.5, 'ink2', 'middle', 500);
    }
    this.dots.push((i) => (b.wind.median[i] != null ? [this.X(i), Y(b.wind.median[i]), 'fc'] : null));
    this.dots.push((i) => (b.gust.median[i] != null ? [this.X(i), Y(b.gust.median[i]), 'fc'] : null));
    this.y = y0 + h + 4;
    if (this.o.allSources) this.modelLegend();
    this.y += 14;
  }

  modelLegend() {
    const cols = this.W < 600 ? 2 : 4;
    const cw = this.PW / cols;
    const items = [{ name: 'Blend', cls: 'fc', dash: '', sw: 2.25 }].concat(
      this.d.models.map((m, k) => ({
        name: `${m.label}${m.tier.tier === 'trusted' ? '' : ` · ${m.tier.tier}`}`,
        cls: m.tier.tier === 'demoted' ? 'grey' : `m${(k % 6) + 1}`,
        dash: m.tier.tier === 'trusted' ? '' : m.tier.tier === 'unproven' ? '5 3' : '0.5 3',
        sw: 1.4,
      })),
    );
    items.forEach((it, k) => {
      const x = (k % cols) * cw;
      const y = this.y + 8 + Math.floor(k / cols) * 15;
      const a: Record<string, string | number> = { x1: x, x2: x + 16, y1: y, y2: y, class: `ln ${it.cls}`, 'stroke-width': it.sw };
      if (it.dash) a['stroke-dasharray'] = it.dash;
      this.out.push(s('line', a));
      this.text(x + 21, y + 3.2, it.name, 9.5, 'ink2', 'start', 400, false, false);
    });
    this.y += 8 + Math.ceil(items.length / cols) * 15;
  }

  /** Rain: the wettest nearby 1 h and 6 h that 2 models reach, against the MMS amounts. */
  rain() {
    const d = this.d;
    const R = d.rain;
    // A server not yet restarted sends no per-model rain; draw nothing rather than the old rule.
    if (!R) return;
    const from = Math.floor(this.nowI);
    const n = Math.max(0, ...R.of);
    const cmp = this.d.issues[this.o.compare]?.rain6;
    this.title('Rain', 'mm · wettest 1 h and 6 h nearby');
    this.note(`${n > 1 ? `What 2 of the ${n} models reach` : 'What the one model reaches'} within 3 hours, ${R.cells > 1 ? 'here or in a neighbouring grid cell' : 'at this grid point'}. Shaded where that reaches an MMS level.`, 'ink3', 9);
    const tideHours = R.highTide.map((v, i) => (v && i >= from && this.inwin(i) ? i : -1)).filter((i) => i >= 0);
    // Inline legend, wrapping on a phone.
    const items: [string, string, boolean][] = [['m2', '1 h', false], ['fc', '6 h', false]];
    if (cmp) items.push(['fc', `6 h, ${this.issueLabel(this.o.compare).toLowerCase()}`, true]);
    let lx = 0;
    let ly = this.y + 6;
    for (const [cls, lab, dash] of [...items, ...(tideHours.length ? [['exc', 'rain at high tide', false] as [string, string, boolean]] : [])]) {
      const w = 24 + lab.length * 9.5 * 0.53 + 14;
      if (lx + w > this.PW && lx > 0) [lx, ly] = [0, ly + 14];
      if (lab === 'rain at high tide') this.out.push(s('rect', { x: lx + 2, y: ly - 2, width: 14, height: 4, rx: 1, class: 'f-exc' }));
      else {
        const a: Record<string, string | number> = { x1: lx, x2: lx + 18, y1: ly, y2: ly, class: `ln ${cls}`, 'stroke-width': cls === 'fc' && !dash ? 2 : 1.5 };
        if (dash) Object.assign(a, { 'stroke-dasharray': GHOST, 'stroke-opacity': 0.75 });
        this.out.push(s('line', a));
      }
      this.text(lx + 22, ly + 3.5, lab, 9.5, 'ink2', 'start', 400, false, false);
      lx += w;
    }
    this.y = ly + 12;

    const y0 = this.y;
    const h = 84;
    const peak = (a: V | undefined) => Math.max(0, ...(a ?? []).slice(Math.max(0, from)).map((v) => v ?? 0));
    const max1 = peak(R.wet1h);
    const max6 = Math.max(peak(R.wet6h), peak(cmp));
    // Each duration's MMS lines up to the first one above its forecast: the next line to watch, not all seven.
    const lines = ([1, 6] as const).flatMap((hrs) => {
      const ls = R.chance.filter((c) => c.hours === hrs);
      const k = ls.findIndex((c) => c.mm > (hrs === 1 ? max1 : max6));
      return ls.slice(0, k < 0 ? ls.length : k + 1);
    });
    const top = Math.max(max1, max6, ...lines.map((l) => l.mm)) * 1.1;
    const Y = (v: number) => y0 + h - (Math.min(v, top) / top) * h;
    this.shade(R.level.map((v, i) => (i >= from ? v : null)), (v) => v >= 1, y0, h, 'MMS level');
    let lastLabel = Infinity;
    for (const l of [...lines].sort((a, b) => a.mm - b.mm)) {
      this.hline(Y(l.mm));
      // Lines closer than a label's height keep the lower label only.
      if (lastLabel - Y(l.mm) < 10) continue;
      this.text(this.PW - 2, Y(l.mm) - 2.5, `${l.mm} mm in ${l.hours} h · level ${l.level}`, 8.5, 'ink3', 'end');
      lastLabel = Y(l.mm);
    }
    for (const v of [0, Math.round(top / 2)]) this.text(this.PW + 5, Y(v) + 3, String(v), 9.5, 'ink3', 'start', 400, false, false);
    for (const p of this.segs(R.wet6h, Y, this.i0)) {
      this.gradientFill(p, y0 + h, 0.2);
      this.line(p, 'fc', 2);
    }
    this.runs((k) => d.issues[k]!.rain6 ?? [], Y);
    this.series(R.wet1h, Y, 'm2', 1.5, undefined, 1, this.i0);
    const p6 = argmaxFrom(R.wet6h, from);
    const p1 = argmaxFrom(R.wet1h, from);
    if (p6 >= 0 && (R.wet6h[p6] ?? 0) >= 1) this.text(this.X(p6), Y(R.wet6h[p6]!) - 5, `6 h: ${num(R.wet6h[p6])} mm`, 9.5, 'fc', 'middle', 650);
    if (p1 >= 0 && (R.wet1h[p1] ?? 0) >= 1) {
      // Below its line when it would sit on the 6-h label.
      const near = p6 >= 0 && Math.abs(this.X(p1) - this.X(p6)) < 70 && Math.abs(Y(R.wet1h[p1]!) - Y(R.wet6h[p6] ?? 0)) < 14;
      this.text(this.X(p1), Y(R.wet1h[p1]!) + (near ? 12 : -5), `1 h: ${num(R.wet1h[p1])} mm`, 9.5, 'm2', 'middle', 650);
    }
    for (const i of tideHours)
      this.out.push(s('rect', { x: this.X(i) - Math.max(this.pxh, 3) / 2, y: y0 + h - 4, width: Math.max(this.pxh, 3), height: 4, class: 'f-exc' }, s('title', {}, `Heavy rain at high tide, ${this.label(i)}`)));
    this.out.push(s('line', { x1: 0, x2: this.PW, y1: y0 + h, y2: y0 + h, class: 'ln hair', 'stroke-width': 1 }));
    this.dots.push((i) => (R.wet6h[i] != null ? [this.X(i), Y(R.wet6h[i]), 'fc'] : null));
    this.dots.push((i) => (R.wet1h[i] != null ? [this.X(i), Y(R.wet1h[i]), 'm2'] : null));
    this.y = y0 + h + 6;

    // Chance of crossing each line drawn above, from the share of models: darker means more models.
    for (const l of lines) {
      const name = `Chance of ${l.mm} mm in ${l.hours} h`;
      this.text(0, this.y + 8, name, 8.5, 'ink3', 'start', 500, false, false);
      const by = this.y + 11;
      this.out.push(s('rect', { x: 0, y: by, width: this.PW, height: 5, rx: 2, class: 'f-grid' }));
      let best = -1;
      for (let i = Math.max(from, this.i0); i < this.i1; i++) {
        const p = l.p[i] ?? 0;
        if (p > (best >= 0 ? (l.p[best] ?? 0) : 0)) best = i;
        if (p < 0.05) continue;
        this.out.push(s('rect', { x: this.X(i), y: by, width: this.pxh + 0.3, height: 5, class: 'f-exc', 'fill-opacity': 0.12 + 0.88 * p }));
      }
      const pb = best >= 0 ? (l.p[best] ?? 0) : 0;
      this.text(Math.max(best >= 0 ? this.X(best) + 2 : 0, name.length * 8.5 * 0.53 + 10), this.y + 8, pb >= 0.05 ? `${Math.round(100 * pb)}% · ${this.label(best)}` : `0 of ${n} models`, 8.5, pb >= 0.05 ? 'ink' : 'ink3', 'start', pb >= 0.05 ? 650 : 400);
      this.y += 19;
    }
    this.y += 10;
  }

  sea() {
    const d = this.d;
    const lvl = d.blend.sea.level;
    const total = lvl.map((v, i) => (v === null ? null : v + (d.blend.sea.setup[i] ?? 0)));
    this.title('Sea level', 'm · tide and surge + waves on the reef');
    this.note('The flooding level of this island is not known; the highest tides are the ones to watch. Measured values are relative to the nearest gauge’s own average.', 'ink3', 9);
    const y0 = this.y;
    const h = 96;
    const vals = [...total, ...lvl, ...(d.gauge?.points.map((p) => p.v) ?? [])].filter((v): v is number => v !== null);
    if (!vals.length) {
      this.text(0, y0 + 12, 'No sea-level forecast for this island yet.', 10, 'ink3', 'start', 400, false, false);
      this.y = y0 + 24;
      return;
    }
    const lo = Math.floor(Math.min(...vals) * 5) / 5 - 0.1;
    const hi = Math.ceil(Math.max(...vals) * 5) / 5 + 0.1;
    const Y = (v: number) => y0 + h - ((v - lo) / (hi - lo)) * h;
    for (const v of [0, 0.5, 1, -0.5]) {
      if (v < lo || v > hi) continue;
      this.out.push(s('line', { x1: 0, x2: this.PW, y1: Y(v), y2: Y(v), class: 'ln grid', 'stroke-width': 1 }));
      this.text(this.PW + 5, Y(v) + 3, v === 0 ? '0' : v > 0 ? `+${v}` : String(v), 8.5, 'ink3', 'start', 400, false, false);
    }
    this.series(lvl, Y, 'tide', 1, undefined, 0.9);
    this.runs((k) => d.issues[k]!.sea, Y);
    const from = Math.floor(this.nowI);
    for (const p of this.segs(total, Y, this.i0)) {
      this.gradientFill(p, y0 + h, 0.22);
      this.line(p, 'fc', 2);
    }
    if (d.gauge) this.measured(d.gauge.points, Y);
    const pk = argmaxFrom(total, from);
    if (pk >= 0) {
      this.out.push(s('circle', { cx: this.X(pk), cy: Y(total[pk]!), r: 3, class: 'f-fc' }));
      this.text(this.X(pk) + 6, Y(total[pk]!) - 5, `${total[pk]! >= 0 ? '+' : ''}${num(total[pk], 2)} m, ${this.label(pk)}`, 9.5, 'ink', 'start', 650);
    }
    const tl = argmaxFrom(lvl, Math.min(from + 12, this.i1));
    if (tl >= 0) this.text(this.X(tl), Y(lvl[tl]!) + 12, 'tide and surge alone', 9, 'ink3', 'middle');
    this.dots.push((i) => (total[i] != null ? [this.X(i), Y(total[i]), 'fc'] : null));
    this.y = y0 + h + 6;
  }

  // ------------------------------------------------------------------ analysis panels
  strength() {
    const st = this.storm;
    if (!st || !st.strength.length) return;
    const pts = st.strength.filter((p) => this.inwin(this.ti(p.t)));
    this.title(`${st.name ? cap1(st.name) : 'Storm'}’s strength`, `km/h at the centre · ${st.agency}, ${st.windAvgMin}-min wind`);
    const changes = st.categoryChanges.filter((c) => this.inwin(this.ti(c.t)));
    if (changes.length)
      this.note(changes.map((c) => `${c.kind === 'observed' ? 'became' : 'forecast to become'} ${c.to} ${when(c.t, this.d.generatedAt)}`).join('; ') + '.', 'ink2', 9.5);
    for (const r of st.rapid) this.note(`Rapid strengthening: +${r.riseKmh} km/h between ${when(r.start, this.d.generatedAt)} and ${when(r.end, this.d.generatedAt)}.`, 'exc', 9.5);
    const y0 = this.y;
    const h = 100;
    const sat = (st.satellite ?? []).filter((p) => this.inwin(this.ti(p.t)));
    const ws = [...st.strength.map((p) => p.kmh), ...sat.map((p) => p.kmh)];
    const lo = Math.max(0, Math.floor((Math.min(...ws) - 10) / 10) * 10);
    const hi = Math.ceil((Math.max(...ws) + 15) / 10) * 10;
    const Y = (v: number) => y0 + h - ((Math.min(Math.max(v, lo), hi) - lo) / (hi - lo)) * h;
    st.scale.forEach((c, k) => {
      const next = st.scale[k + 1]?.minKmh ?? Infinity;
      const a = Math.max(c.minKmh, lo);
      const b = Math.min(next, hi);
      if (b <= a) return;
      this.out.push(s('rect', { x: 0, y: Y(b), width: this.PW, height: Y(a) - Y(b), class: `f-cat ${catClass(st.agency, c.code)}`, 'fill-opacity': 0.08 }));
      if (Y(a) - Y(b) > 11) this.text(3, Y(b) + 10, c.name, 8.5, 'ink3', 'start', 500, true, false);
    });
    for (let k = 1; k < pts.length; k++) {
      const a = pts[k - 1]!;
      const b = pts[k]!;
      const cat = [...st.scale].reverse().find((c) => b.kmh >= c.minKmh);
      const ln = s('line', { x1: this.X(this.ti(a.t)), x2: this.X(this.ti(b.t)), y1: Y(a.kmh), y2: Y(b.kmh), class: `ln-cat ${catClass(st.agency, cat?.code)}`, 'stroke-width': 2.25, 'stroke-linecap': 'round' });
      if (b.kind === 'forecast') ln.setAttribute('stroke-dasharray', '4 3');
      this.out.push(ln);
    }
    for (const c of changes) {
      const p = st.strength.find((q) => q.t === c.t);
      if (!p) continue;
      this.out.push(s('circle', { cx: this.X(this.ti(c.t)), cy: Y(p.kmh), r: 3.5, class: `f-cat ${catClass(st.agency, c.toCode)}` }));
    }
    // Satellite estimates: small grey dots between official updates, labelled so nobody reads them as the category.
    for (const p of sat) this.out.push(s('circle', { cx: this.X(this.ti(p.t)), cy: Y(p.kmh), r: 1.8, class: 'f-grey', 'fill-opacity': 0.7 }, s('title', {}, `Satellite estimate (CIMSS), ${when(p.t, this.d.generatedAt)}: ${p.kmh} km/h, 1-minute wind. Unofficial.`)));
    const lastSat = sat[sat.length - 1];
    if (lastSat) this.text(Math.min(this.X(this.ti(lastSat.t)) + 5, this.PW - 4), Y(lastSat.kmh) - 5, 'satellite estimate (CIMSS)', 8.5, 'ink3', this.X(this.ti(lastSat.t)) + 120 > this.PW ? 'end' : 'start', 400);
    for (let v = lo; v <= hi; v += 20) this.text(this.PW + 5, Y(v) + 3, String(v), 9, 'ink3', 'start', 400, false, false);
    this.bandY = this.bandY ?? y0;
    this.y = y0 + h + 16;
  }

  distance() {
    const st = this.storm;
    if (!st || !st.distance.length) return;
    this.title(`Distance from ${this.d.island.name}`, 'km · closer is higher', driftNote(st.earlier.map((e) => e.closestT).reverse().concat(st.closest?.t ?? null)));
    const y0 = this.y;
    const h = 64;
    const kms = st.distance.map((p) => p.km);
    const hi = Math.ceil(Math.max(...kms) / 100) * 100;
    const Y = (km: number) => y0 + (Math.min(km, hi) / hi) * h;
    const p = st.distance.map((q) => [this.X(this.ti(q.t)), Y(q.km)] as Pt).filter((q) => q[0] >= 0 && q[0] <= this.PW);
    this.line(p, 'fc', 2);
    if (st.closest && this.inwin(this.ti(st.closest.t))) {
      const x = this.X(this.ti(st.closest.t));
      this.out.push(s('circle', { cx: x, cy: Y(st.closest.km), r: 3, class: 'f-fc' }));
      this.text(x + 6, Y(st.closest.km) + 3, `closest ${st.closest.km} km ${st.closest.direction}, ${when(st.closest.t, this.d.generatedAt)}`, 9.5, 'ink', 'start', 650);
    }
    st.earlier.forEach((e, k) => {
      if (e.closestT === null || e.closestKm === null || !this.inwin(this.ti(e.closestT))) return;
      this.out.push(s('circle', { cx: this.X(this.ti(e.closestT)), cy: Y(e.closestKm), r: 2.5, class: 'f-fc', 'fill-opacity': EARLIER_OPACITY[k + 1] ?? 0.28 }));
    });
    for (const v of [0, hi / 2, hi]) this.text(this.PW + 5, Y(v) + 3, String(v), 9, 'ink3', 'start', 400, false, false);
    this.y = y0 + h + 16;
  }

  speed() {
    const st = this.storm;
    if (!st || st.speed.length < 2) return;
    this.title('Forward speed', 'km/h', driftNote(st.earlier.map((e) => e.speedKmh).reverse(), (v) => `${v}`, 'earlier advisories'));
    const y0 = this.y;
    const h = 52;
    const hi = Math.max(20, Math.ceil(Math.max(...st.speed.map((q) => q.kmh)) / 5) * 5 + 5);
    const Y = (v: number) => y0 + h - (Math.min(v, hi) / hi) * h;
    const p = st.speed.map((q) => [this.X(this.ti(q.t)), Y(q.kmh)] as Pt).filter((q) => q[0] >= 0 && q[0] <= this.PW);
    this.line(p, 'fc', 2);
    for (const v of [0, hi]) this.text(this.PW + 5, Y(v) + 3, String(v), 9, 'ink3', 'start', 400, false, false);
    this.y = y0 + h + 16;
  }

  scoresPanel() {
    const sc = this.o.scores ?? [];
    this.title('Which forecasts are right most often', 'wind and heavy rain');
    this.note('Wind 50 km/h or more, forecast 1–3 days ahead, against airport measurements. Bar: share of real events it forecast; whisker: 95% range; FA: share of its warnings that did not happen.', 'ink3', 9);
    this.hitBars(
      sc.filter((x) => x.pairs > 0 || x.hits + x.misses > 0).map((m) => ({ ...m, why: `${m.label} is left out of the blend: ${m.tier.reason}.` })),
      'No wind of 50 km/h or more has been measured yet, so no forecast can be scored. Every model is unproven and stays in the blend.',
    );
    this.note('Heavy rain (MMS level 1: 50 mm in 1 h or 80 mm in 6 h), forecast 6–72 h ahead, against MMS rain gauges, within 3 h. Until a model has 8 such events, its wind record decides whether it counts for the rain level.', 'ink3', 9);
    this.hitBars(
      sc.flatMap((m) => (m.rain && (m.rain.pairs6h > 0 || m.rain.hits + m.rain.misses > 0) ? [{ ...m.rain, label: m.label, why: `${m.label} is left out of the rain level: ${m.rain.tier.reason}.` }] : [])),
      'No heavy rain has been measured at an MMS gauge yet, so no rain forecast can be scored.',
    );
  }

  /** One bar per model: share of real events it forecast, its 95% range and false-alarm share. */
  hitBars(sc: { label: string; hits: number; misses: number; hitRate: number | null; hitRateCi: [number, number] | null; falseAlarmRatio: number | null; tier: Score['tier']; why: string }[], none: string) {
    if (!sc.length || sc.every((x) => x.hits + x.misses === 0)) {
      this.note(none, 'ink2', 9.5);
      this.y += 8;
      return;
    }
    const labW = this.W < 600 ? 120 : 200;
    const tw = this.W < 600 ? 100 : 150;
    const barW = this.PW - labW - tw;
    const rows = [...sc].sort((a, b) => (b.hitRate ?? -1) - (a.hitRate ?? -1));
    rows.forEach((m, k) => {
      const y = this.y + 6 + k * 19;
      this.text(0, y + 8, m.label, 10, m.tier.tier === 'trusted' ? 'ink' : 'ink2', 'start', k === 0 ? 600 : 500, false, false);
      this.out.push(s('rect', { x: labW, y: y + 1, width: barW, height: 8, rx: 4, class: 'f-grid' }));
      if (m.hitRate !== null) {
        const bar = s('rect', { x: labW, y: y + 1, width: barW * m.hitRate, height: 8, rx: 4, class: m.tier.tier === 'demoted' ? 'bar-demoted' : 'f-fc' });
        if (m.tier.tier === 'unproven') bar.setAttribute('fill-opacity', '0.38');
        this.out.push(bar);
      }
      if (m.hitRateCi) {
        const [lo, hi] = m.hitRateCi;
        const yy = y + 5;
        this.out.push(s('path', { d: `M${f(labW + barW * lo)},${f(yy - 4)} V${f(yy + 4)} M${f(labW + barW * lo)},${f(yy)} H${f(labW + barW * hi)} M${f(labW + barW * hi)},${f(yy - 4)} V${f(yy + 4)}`, class: 'ln ink', 'stroke-width': 1 }));
      }
      const fa = m.falseAlarmRatio;
      this.text(labW + barW + 6, y + 8.5, `${m.hitRate === null ? '–' : Math.round(100 * m.hitRate) + '%'}${fa === null ? '' : ` · FA ${Math.round(100 * fa)}%`}`, 10, fa !== null && fa > 0.3 ? 'exc' : 'ink', 'start', 650, false, false);
    });
    this.y += 6 + rows.length * 19 + 4;
    const left = rows.filter((m) => m.tier.tier === 'demoted');
    if (left.length) this.note(left.map((m) => m.why).join(' '), 'ink3', 9);
    this.y += 8;
  }

  totals() {
    const d = this.d;
    this.title('Rain total', 'mm, rolling', driftNote(d.issues.map((x) => x.rain24Peak), (v) => `${v}`, '24 h peak'));
    const y0 = this.y;
    const h = 64;
    const from = Math.floor(this.nowI);
    const r24 = d.blend.rain.rolling24;
    const r72 = d.blend.rain.rolling72;
    const top = Math.max(50, ...r72.map((v) => v ?? 0)) * 1.1;
    const Y = (v: number) => y0 + h - (Math.min(v, top) / top) * h;
    // Drawn since the storm formed; the labelled peaks are still the forecast ones, from now on.
    this.series(r72, Y, 'fc', 1.25, undefined, 0.5, 0);
    this.series(r24, Y, 'fc', 2, undefined, 1, 0);
    const p24 = argmaxFrom(r24, from);
    if (p24 >= 0) this.text(this.X(p24), Y(r24[p24]!) - 5, `24 h: ${num(r24[p24])} mm`, 9.5, 'fc', 'middle', 650);
    const p72 = argmaxFrom(r72, from);
    if (p72 >= 0) this.text(this.X(p72), Y(r72[p72]!) - 5, `72 h: ${num(r72[p72])} mm`, 9.5, 'ink2', 'middle', 500);
    for (const v of [0, Math.round(top / 2)]) this.text(this.PW + 5, Y(v) + 3, String(v), 9, 'ink3', 'start', 400, false, false);
    this.y = y0 + h + 16;
  }

  waves() {
    const w = this.d.blend.waves;
    this.title('Waves', `m · swell and wind sea (${this.d.waveModels.join(', ')})`);
    const y0 = this.y;
    const h = 64;
    const from = 0;
    const top = Math.max(2, ...w.hs.map((v) => v ?? 0)) * 1.15;
    const Y = (v: number) => y0 + h - (Math.min(v, top) / top) * h;
    this.hline(Y(2.5));
    this.text(this.PW - 2, Y(2.5) - 2.5, '2.5 · unsafe for boats', 8.5, 'ink3', 'end');
    this.series(w.swellH, Y, 'fc', 2, undefined, 1, from);
    this.series(w.windSeaH, Y, 'tide', 1.5, undefined, 1, from);
    for (let i = from + 6; i < this.i1; i += 24) {
      const v = w.swellH[i];
      const t = w.swellT[i];
      if (v == null || t == null) continue;
      this.text(this.X(i), Y(v) - 5, `swell ${num(v, 1)} m, ${num(t)} s`, 9, 'fc', 'middle', 600);
    }
    for (const v of [0, Math.round(top)]) this.text(this.PW + 5, Y(v) + 3, String(v), 9, 'ink3', 'start', 400, false, false);
    this.dots.push((i) => (w.swellH[i] != null ? [this.X(i), Y(w.swellH[i]), 'fc'] : null));
    this.y = y0 + h + 16;
  }

  // ------------------------------------------------------------------ axis, overlays, build
  axis() {
    const y = this.y;
    const step = this.pxh * 3 >= 19 ? 3 : this.pxh * 6 >= 19 ? 6 : 12;
    this.out.push(s('line', { x1: 0, x2: this.PW, y1: y, y2: y, class: 'ln thr', 'stroke-width': 1 }));
    for (let i = Math.ceil(this.i0 / step) * step; i <= this.i1; i += step) {
      const x = this.X(i);
      const mid = hourOfDay(this.d.times[i]!) === 0;
      this.out.push(s('line', { x1: x, x2: x, y1: y, y2: y + (mid ? 6 : 3), class: 'ln thr', 'stroke-width': 1 }));
      if ((x > 0 && x < this.PW - 6) || (x === 0 && mid)) this.text(x, y + 15, hh(this.d.times[i]!), 9.5, mid ? 'ink' : 'ink3', 'middle', mid ? 600 : 400, false);
    }
    // Dates under the hours, centred in each day, so the axis reads without hovering.
    for (let i = 0; i < this.i1; i += 24) {
      const st = Math.max(i, this.i0);
      const en = Math.min(i + 24, this.i1);
      if (en - st < 6) continue;
      const t = this.d.times[i]!;
      const w = this.X(en) - this.X(st);
      const full = dayDate(t);
      const short = full.split(' ').slice(0, 2).join(' ');
      this.text((this.X(st) + this.X(en)) / 2, y + 29, w > full.length * 5.6 + 6 ? full : short, 10, 'ink2', 'middle', 500, false, false);
    }
    this.y = y + 36;
  }

  overlays(bottom: number, py: number) {
    const d = this.d;
    for (let i = Math.ceil(this.i0 / 24) * 24; i <= this.i1; i += 24) this.under.push(s('line', { x1: this.X(i), x2: this.X(i), y1: this.topY, y2: bottom, class: 'ln grid', 'stroke-width': 1 }));
    const band = this.bandY ?? this.topY;
    if (this.o.layer === 'analysis' && this.storm)
      for (const c of this.storm.categoryChanges) {
        const i = this.ti(c.t);
        if (!this.inwin(i)) continue;
        this.out.push(s('line', { x1: this.X(i), x2: this.X(i), y1: band, y2: bottom, class: `ln-cat ${catClass(this.storm.agency, c.toCode)}`, 'stroke-opacity': 0.6, 'stroke-width': 1, 'stroke-dasharray': '2 3' }));
      }
    if (this.storm?.closest) {
      const i = this.ti(this.storm.closest.t);
      if (this.inwin(i)) this.out.push(s('line', { x1: this.X(i), x2: this.X(i), y1: band, y2: bottom, class: 'ln fc', 'stroke-opacity': 0.5, 'stroke-width': 1, 'stroke-dasharray': '1 2.5', 'stroke-linecap': 'round' }));
    }
    const w = d.impact.worst;
    if (w)
      for (const i of [this.ti(w.start), this.ti(w.end) + 1])
        if (this.inwin(i)) this.out.push(s('line', { x1: this.X(i), x2: this.X(i), y1: this.topY - 1, y2: bottom, class: 'ln exc', 'stroke-opacity': 0.55, 'stroke-width': 1, 'stroke-dasharray': '3 3' }));
    if (this.inwin(this.nowI)) {
      const x = this.X(this.nowI);
      this.out.push(s('line', { x1: x, x2: x, y1: this.topY, y2: py, class: 'ln ink', 'stroke-width': 1 }));
      this.out.push(s('rect', { x: x - 34, y: py, width: 68, height: 16, rx: 8, class: 'f-ink' }));
      this.out.push(s('text', { x, y: py + 11.2, 'font-size': 9.5, 'font-weight': 600, 'text-anchor': 'middle', class: 't-bg' }, `Now · ${hh(d.generatedAt)}:${new Date(d.generatedAt * 1000).toISOString().slice(14, 16)}`));
    }
  }

  build(): { svg: SVGSVGElement; setCross: (i: number) => void } {
    this.legend();
    this.header();
    if (this.o.layer === 'analysis') {
      this.strength();
      this.distance();
      this.speed();
      this.scoresPanel();
      this.totals();
      this.waves();
    } else {
      this.chance();
      this.wind();
      this.rain();
      this.sea();
    }
    const bottom = this.y;
    this.axis();
    const py = this.y;
    this.overlays(bottom, py);
    this.y += 22;
    const height = this.y + 4;
    const svg = s('svg', { width: this.W, height, viewBox: `0 0 ${this.W} ${f(height)}`, role: 'img', class: 'chart', 'aria-label': `${this.d.island.name} forecast chart` });
    svg.append(...this.under, ...this.out);
    // Crosshair: one line through every panel, snapping to the hour.
    const cross = s('g', { class: 'cross' });
    svg.append(cross);
    const setCross = (i: number) => {
      cross.replaceChildren();
      const x = this.X(i);
      cross.append(s('line', { x1: x, x2: x, y1: this.topY, y2: py, class: 'ln ink', 'stroke-width': 1.25 }));
      for (const dot of this.dots) {
        const p = dot(i);
        if (p) cross.append(s('circle', { cx: p[0], cy: p[1], r: 3.4, class: `dot ${p[2]}`, 'stroke-width': 1.75 }));
      }
      cross.append(s('rect', { x: x - 31, y: py, width: 62, height: 16, rx: 8, class: 'f-ink' }), s('text', { x, y: py + 11.2, 'font-size': 9.5, 'font-weight': 600, 'text-anchor': 'middle', class: 't-bg' }, this.label(i)));
    };
    const hit = s('rect', { x: 0, y: this.topY, width: this.PW, height: Math.max(0, py - this.topY), class: 'hit' });
    svg.append(hit);
    let timer = 0;
    const nowIdx = () => Math.min(this.i1, Math.max(this.i0, Math.round(this.nowI)));
    const move = (e: PointerEvent) => {
      const box = svg.getBoundingClientRect();
      const x = ((e.clientX - box.left) / box.width) * this.W;
      const i = Math.min(this.i1, Math.max(this.i0, Math.round(x / this.pxh + this.i0)));
      window.clearTimeout(timer);
      setCross(i);
      this.o.onScrub?.(i);
    };
    hit.addEventListener('pointerdown', move);
    hit.addEventListener('pointermove', move);
    const release = () => {
      window.clearTimeout(timer);
      // Keep the last position for 3 s, then return to now.
      timer = window.setTimeout(() => {
        cross.replaceChildren();
        this.o.onScrub?.(nowIdx());
      }, 3000);
    };
    hit.addEventListener('pointerup', release);
    hit.addEventListener('pointerleave', release);
    hit.addEventListener('pointercancel', release);
    return { svg, setCross };
  }
}

function argmaxFrom(a: V, from: number): number {
  let best = -1;
  for (let i = Math.max(0, from); i < a.length; i++) {
    const v = a[i];
    if (v !== null && v !== undefined && (best < 0 || v > (a[best] ?? -Infinity))) best = i;
  }
  return best;
}

const cap1 = (x: string) => x.charAt(0) + x.slice(1).toLowerCase();

/** "peak: Fri 00 → 02 → 04 → 08": where each forecast, oldest first, put the key moment. */
function driftNote(vals: (number | null)[], fmt?: (v: number) => string, lead = 'peak'): string | undefined {
  const xs = vals.filter((v): v is number => v !== null).reverse();
  if (xs.length < 2) return undefined;
  const show = fmt ?? ((t: number) => `${dayShort(t)} ${hh(t)}`);
  return `${lead}: ${xs.map(show).join(' → ')}`;
}

function timingNote(d: IslandData): string {
  const w = d.impact.worst;
  if (!w) return '';
  const r = d.impact.range;
  let s1 = `most likely from ${when(w.start, d.generatedAt)}`;
  if (r && r.start < w.start) s1 += `, 1-in-10 chance from ${when(r.start, d.generatedAt)}`;
  const starts = d.issues.map((x) => x.worstStart).filter((v): v is number => v !== null).reverse();
  let trend = '';
  if (starts.length >= 3) {
    const later = starts.every((v, k) => k === 0 || v >= starts[k - 1]!) && starts[starts.length - 1]! > starts[0]!;
    const earlier = starts.every((v, k) => k === 0 || v <= starts[k - 1]!) && starts[starts.length - 1]! < starts[0]!;
    if (later) trend = ' Each recent forecast has put it later, so allow for later again.';
    if (earlier) trend = ' Each recent forecast has put it earlier, so be ready sooner.';
  }
  return `${s1}.${trend}`;
}
