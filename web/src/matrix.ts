// Islands × time ("When each island gets its worst"): rows in the order islands are hit, columns are
// hours in Maldives time, cells are impact levels. Geometry follows design/source/matrix.py.
import { el, s, H, hh, hhmm, dayDate, dayLong, hourOfDay, MMS_RANK, type IslandSummary, type OverviewData } from './lib.ts';

type Row = IslandSummary;

const mode = (a: number[]): number | null => {
  const n = new Map<number, number>();
  for (const v of a) n.set(v, (n.get(v) ?? 0) + 1);
  let best: number | null = null;
  for (const [v, c] of n) if (best === null || c > (n.get(best) ?? 0)) best = v;
  return best;
};
const isles = (n: number, noun = 'island') => `${n} ${noun}${n === 1 ? '' : 's'}`;
// Name lists only while they stay readable; beyond that the count says enough.
const named = (a: Row[]) => (a.length && a.length <= 4 ? ` (${a.map((r) => r.name).join(', ')})` : '');
const shiftH = (r: Row) => (r.worst && r.prevWorstStart !== null ? Math.round((r.worst.start - r.prevWorstStart) / H) : 0);

/** Level changed, or the worst window moved by 2 h or more, against the earlier forecast. */
export function changedSince(r: Row): boolean {
  return (r.prevMaxLevel !== null && r.prevMaxLevel !== r.maxLevel) || Math.abs(shiftH(r)) >= 2;
}

/** Order islands are hit: worst window start, then higher level first; islands with no worst last. */
const hitOrder = (rows: Row[]) =>
  [...rows].sort((a, b) => (a.worst?.start ?? Infinity) - (b.worst?.start ?? Infinity) || b.maxLevel - a.maxLevel || a.name.localeCompare(b.name));

/** `noun`: what a row is, for the sentence ("3 islands up a level"). */
export function sinceSummary(isl: Row[], noun = 'island'): string {
  const prevAt = mode(isl.flatMap((r) => (r.prevAsOf === null ? [] : [r.prevAsOf])));
  if (prevAt === null) return 'No earlier forecast to compare with yet.';
  const up = isl.filter((r) => r.prevMaxLevel !== null && r.maxLevel > r.prevMaxLevel);
  const down = isl.filter((r) => r.prevMaxLevel !== null && r.maxLevel < r.prevMaxLevel);
  const out: string[] = [];
  if (up.length || down.length) {
    const oneStep = up.every((r) => r.maxLevel - (r.prevMaxLevel ?? 0) === 1);
    const u = up.length ? `${isles(up.length, noun)} up${oneStep ? ' a level' : ''}${named(up)}` : '';
    const d = down.length ? `${up.length ? down.length : isles(down.length, noun)} down${named(down)}` : '';
    out.push(`${[u, d].filter(Boolean).join(', ')}.`);
  } else out.push(`no ${noun} changed level.`);
  const later = isl.filter((r) => shiftH(r) >= 2);
  const earlier = isl.filter((r) => shiftH(r) <= -2);
  const [g, dir, other, otherDir] = later.length >= earlier.length ? [later, 'later', earlier, 'earlier'] : [earlier, 'earlier', later, 'later'];
  if (g.length) {
    const hours = g.map((r) => Math.abs(shiftH(r)));
    const a = Math.min(...hours);
    const b = Math.max(...hours);
    const day = mode(g.map((r) => Math.floor(((r.worst?.start ?? 0) + 5 * H) / 86400)));
    const dayName = day === null ? 'The' : `${dayLong(day * 86400 - 5 * H + 12 * H)}’s`;
    out.push(`${dayName} worst moved ${a === b ? a : `${a}–${b}`} h ${dir} on ${isles(g.length, noun)}${other.length ? `, ${otherDir} on ${other.length}` : ''}.`);
  }
  const differ = isl.filter((r) => r.mms && MMS_RANK[r.mms] !== r.maxLevel);
  // Impact level leads; a disagreement with MMS is worth a sentence only for a few named islands.
  if (differ.length && differ.length <= 2)
    for (const r of differ) out.push(`${r.name} is level ${r.maxLevel} but MMS has it at ${r.mms} (level ${r.mms ? MMS_RANK[r.mms] : 0}).`);
  return `Since ${hhmm(prevAt)}: ${out.join(' ')}`;
}

/** Pearson correlation; 0 when either side does not vary. */
function corr(x: number[], y: number[]): number {
  const n = x.length;
  const mx = x.reduce((a, b) => a + b, 0) / n;
  const my = y.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = (x[i] ?? 0) - mx;
    const dy = (y[i] ?? 0) - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0;
}

export function allIslandsAnswer(isl: Row[], any = 'island'): string {
  const hit = isl.filter((r): r is Row & { worst: { start: number; end: number } } => !!r.worst && r.maxLevel > 0);
  if (!hit.length) return `No threshold exceeded at any ${any} in this forecast.`;
  const top = Math.max(...hit.map((r) => r.maxLevel));
  const g = hit.filter((r) => r.maxLevel === top);
  const a = Math.min(...g.map((r) => r.worst.start));
  const b = Math.max(...g.map((r) => r.worst.end)) + H;
  const sameDay = dayLong(a) === dayLong(b - 1) && b - a < 86400;
  const when = sameDay ? `on ${dayLong(a)}, ${hhmm(a)} to ${hhmm(b)}` : `from ${dayLong(a)} ${hhmm(a)} to ${dayLong(b)} ${hhmm(b)}`;
  // Direction from the order the islands are hit, not from the storm: whichever of longitude or
  // latitude lines up best with the start times.
  const pool = g.length >= 3 ? g : hit;
  const starts = pool.map((r) => r.worst.start);
  const cLon = corr(starts, pool.map((r) => r.lon));
  const cLat = corr(starts, pool.map((r) => r.lat));
  let dir = '';
  if (Math.max(Math.abs(cLon), Math.abs(cLat)) >= 0.5)
    dir = Math.abs(cLon) >= Math.abs(cLat) ? (cLon < 0 ? 'east to west' : 'west to east') : cLat < 0 ? 'north to south' : 'south to north';
  const lats = g.map((r) => r.lat);
  const mid = lats.reduce((x, y) => x + y, 0) / lats.length;
  const region = Math.max(...lats) - Math.min(...lats) > 4 ? '' : mid >= 5.5 ? 'northern ' : mid >= 2 ? 'central ' : 'southern ';
  return `Worst ${when}${dir ? `, moving ${dir} across the ${region}atolls` : region ? ` in the ${region}atolls` : ''}.`;
}

export function matrix(o: OverviewData, rows: Row[], width: number, mine: Map<string, string | null>, empty = 'No island to show.'): SVGSVGElement {
  const { times, generatedAt } = o.overview;
  if (!rows.length || times.length < 2) {
    const svg = s('svg', { width, height: 40, viewBox: `0 0 ${width} 40`, class: 'matrix mx', role: 'img' });
    svg.append(s('text', { x: 0, y: 24, 'font-size': 13, class: 't-ink3' }, empty));
    return svg;
  }
  const t0 = times[0] ?? 0;
  const T = (i: number) => t0 + i * H;
  const idx = (t: number) => (t - t0) / H;
  const big = width >= 700;
  const lw = big ? 190 : 100;
  const rh = big ? 24 : 17;
  const cc = big ? 140 : 60;
  const i0 = Math.max(0, Math.floor(idx(generatedAt - 6 * H)));
  const i1 = times.length - 1;
  const PW = width - lw - 6 - cc;
  const pxh = PW / (i1 - i0);
  const X = (i: number) => lw + (Math.min(Math.max(i, i0), i1) - i0) * pxh;
  const top = 34;
  const ordered = hitOrder(rows);
  const Hb = top + ordered.length * rh;
  const height = Hb + 54;
  const svg = s('svg', {
    width,
    height,
    viewBox: `0 0 ${width} ${height}`,
    class: 'matrix mx',
    role: 'img',
    'aria-label': 'Islands in the order they are hit, against time, coloured by impact level, with each island’s worst window',
  });
  const text = (x: number, y: number, str: string, size: number, cls: string, anchor: 'start' | 'middle' | 'end' = 'start', weight = 400) =>
    s('text', { x: x.toFixed(1), y: y.toFixed(1), 'font-size': size, 'font-weight': weight, 'text-anchor': anchor, class: cls }, str);
  const out: SVGElement[] = [];

  // Change column header.
  const cx0 = lw + PW + 6;
  const prevAt = mode(ordered.flatMap((r) => (r.prevAsOf === null ? [] : [r.prevAsOf])));
  out.push(text(cx0 + cc / 2, 12, big ? 'level change' : 'changed', big ? 11 : 9.5, 't-ink2', 'middle', 600));
  out.push(text(cx0 + cc / 2, 25, big ? (prevAt !== null ? `since ${hhmm(prevAt)}, and when` : 'and when') : 'level · when', 8.5, 't-ink3', 'middle'));

  // Day header with dates, and the night band.
  const cuts = [i0];
  for (let i = i0 + 1; i < i1; i++) if (hourOfDay(T(i)) === 0) cuts.push(i);
  cuts.push(i1);
  for (let k = 0; k + 1 < cuts.length; k++) {
    const a = cuts[k] ?? i0;
    const b = cuts[k + 1] ?? i1;
    if (b - a < 4) continue;
    const w = X(b) - X(a);
    const full = dayDate(T(a)); // "Thu 10 Dec"
    const lab = w > full.length * 6.4 ? full : w > 36 ? full.split(' ').slice(0, 2).join(' ') : full.split(' ')[1] ?? '';
    out.push(text((X(a) + X(b)) / 2, 12, lab, 11, 't-ink', 'middle', 600));
  }
  out.push(s('rect', { x: lw, y: 20, width: PW, height: 5, rx: 2.5, class: 'f-grid' }));
  for (let i = i0; i < i1; ) {
    const night = (j: number) => hourOfDay(T(j)) >= 18 || hourOfDay(T(j)) < 6;
    let j = i;
    while (j < i1 && night(j) === night(i)) j++;
    if (night(i)) out.push(s('rect', { x: X(i), y: 20, width: X(j) - X(i), height: 5, rx: 2.5, class: 'f-night' }));
    i = j;
  }
  out.push(text(lw - 6, 25, 'night', 8.5, 't-ink3', 'end'));
  out.push(text(lw - 8, 12, 'MMS', 8.5, 't-ink3', 'end', 600));

  const names = new Map<string, number>();
  for (const r of ordered) names.set(r.name, (names.get(r.name) ?? 0) + 1);
  ordered.forEach((r, k) => {
    const y = top + k * rh;
    const isMine = mine.has(r.id);
    const lv = (i: number) => r.levels[i] ?? 0;
    const a = s('a', { href: `/island/${r.id}`, 'data-nav': '', class: 'mx-row' });
    a.append(s('rect', { x: 0, y, width, height: rh, class: k % 2 === 0 ? 'mx-bg even' : 'mx-bg' }));
    // Cells: runs of equal level; level 0 is the pale "no threshold exceeded" green.
    for (let i = i0; i < i1; ) {
      const v = lv(i);
      let j = i;
      while (j < i1 && lv(j) === v) j++;
      a.append(s('rect', { x: X(i), y: y + 2, width: X(j) - X(i), height: rh - 4, class: `f-lv${v} mx-c${v}` }));
      i = j;
    }
    const w = r.worst;
    if (w) {
      const ws = idx(w.start);
      const we = idx(w.end) + 1;
      // 10–90% range: how much earlier or later the worst could start and end.
      const wy = y + rh / 2;
      if (r.range)
        for (const [p, q] of [[idx(r.range.start), ws], [we, idx(r.range.end) + 1]] as const)
          if (X(q) > X(p)) a.append(s('line', { x1: X(p), x2: X(q), y1: wy, y2: wy, class: `ln s-lv${r.maxLevel}`, 'stroke-width': 1.5 }));
      const fs = big ? 10 : 8.5;
      const wpx = X(we) - X(ws);
      // A window that runs past midnight names its days, where there is room, so "18–13" is not misread.
      const days = dayDate(w.start).split(' ')[0] !== dayDate(w.end + H).split(' ')[0];
      const long = `${dayDate(w.start).split(' ')[0] ?? ''} ${hh(w.start)}–${dayDate(w.end + H).split(' ')[0] ?? ''} ${hh(w.end + H)}`;
      const lab = days && long.length * fs * 0.55 + 4 < wpx ? long : `${hh(w.start)}–${hh(w.end + H)}`;
      if (lab.length * fs * 0.55 + 4 < wpx) a.append(text((X(ws) + X(we)) / 2, wy + fs * 0.36, lab, fs, `t-lvt${r.maxLevel}`, 'middle', 700));
      else if (we <= i1) a.append(text(X(we) + 3, wy + fs * 0.36, lab, fs, r.maxLevel >= 3 ? 't-exc halo' : 't-ink2 halo', 'start', 650));
    }
    // Hours that changed level against the earlier forecast: where it rose to its new level, or
    // where it was at its old level and is now lower. Only when the island's level changed.
    const pl = r.prevMaxLevel;
    if (pl !== null && pl !== r.maxLevel && r.prevLevels.length) {
      const old = (i: number) => r.prevLevels[i] ?? 0;
      const up = r.maxLevel > pl;
      const key = (i: number) => (up ? lv(i) === r.maxLevel && old(i) < lv(i) : old(i) === pl && lv(i) < old(i));
      for (let i = i0; i < i1; ) {
        if (!key(i)) {
          i++;
          continue;
        }
        let j = i;
        while (j < i1 && key(j)) j++;
        a.append(s('rect', { x: X(i), y: y + 1.5, width: X(j) - X(i), height: rh - 3, class: `mx-changed ${up ? 'up' : 'down'}` }));
        i = j;
      }
    }
    // Where the earlier forecast put the worst window, when it moved.
    if (w && r.prevWorstStart !== null && r.prevWorstEnd !== null && (r.prevWorstStart !== w.start || r.prevWorstEnd !== w.end)) {
      const xa = X(idx(r.prevWorstStart));
      const xb = X(idx(r.prevWorstEnd) + 1);
      const gy = y + 1.2;
      if (xb > xa) a.append(s('path', { d: `M${xa.toFixed(1)},${(gy + 3).toFixed(1)} V${gy.toFixed(1)} H${xb.toFixed(1)} V${(gy + 3).toFixed(1)}`, class: 'mx-prev' }));
    }
    // Change column.
    if (pl !== null && pl !== r.maxLevel) {
      const up = r.maxLevel > pl;
      // Worse reads magenta, eased reads blue, whatever the level colours are.
      a.append(s('rect', { x: cx0 + 3, y: y + 2, width: cc - 6, height: rh - 4, rx: 4, class: `mx-chg ${up ? 'up' : 'down'}` }));
      const at = r.asOf !== null ? hhmm(r.asOf) : '';
      const lab = big ? `${pl} → ${r.maxLevel} ${up ? 'up' : 'down'}${at ? ` · ${at} fcst` : ''}` : `${pl}→${r.maxLevel} ${at}`;
      a.append(text(cx0 + cc / 2, y + rh / 2 + 3.4, lab, big ? 10.5 : 8.5, up ? 'mx-chg-t up' : 'mx-chg-t down', 'middle', 700));
    }
    // When the storm passes closest.
    if (r.closestAt !== null) {
      const ci = idx(r.closestAt);
      if (ci >= i0 && ci <= i1) a.append(s('circle', { cx: X(ci), cy: y + rh - 2.5, r: 2.6, class: 'mx-closest' }));
    }
    // MMS alert for the atoll: secondary to our impact level, so a small square only.
    const ax = lw - 13;
    if (r.mms) a.append(s('rect', { x: ax, y: y + rh / 2 - 4.5, width: 9, height: 9, rx: 2, class: `f-mms-${r.mms}` }));
    // Row label: atoll added where names repeat; My places bold, with the person's label on desktop.
    const label = mine.get(r.id);
    let name = (names.get(r.name) ?? 0) > 1 ? `${r.name} (${r.atoll})` : r.name;
    if (isMine && big && label && label !== r.name) name += ` · ${label}`;
    const size = big ? 12 : 10.5;
    const room = Math.floor((lw - 26) / (size * 0.56));
    if (name.length > room) name = `${name.slice(0, Math.max(1, room - 1))}…`;
    a.append(text(lw - 20, y + rh / 2 + 4, name, size, isMine ? 't-ink' : 't-ink2', 'end', isMine ? 650 : 450));
    if (isMine) a.append(s('circle', { cx: 3, cy: y + rh / 2, r: 2.5, class: 'f-ink' }));
    a.append(s('title', {}, `${r.name}, ${r.atoll}: impact level ${r.maxLevel}${w ? `, worst ${dayDate(w.start).split(' ')[0] ?? ''} ${hhmm(w.start)}–${hhmm(w.end + H)}` : ''}`));
    out.push(a);
  });

  // Midnight lines, hour axis with dates under each midnight, and now.
  for (let i = i0; i <= i1; i++) if (hourOfDay(T(i)) === 0) out.push(s('line', { x1: X(i), x2: X(i), y1: 18, y2: Hb, class: 'ln thr', 'stroke-width': 0.75 }));
  const step = pxh * 3 >= 19 ? 3 : pxh * 6 >= 19 ? 6 : 12;
  for (let i = i0; i <= i1; i++) {
    const h = hourOfDay(T(i));
    if (h % step) continue;
    const x = X(i);
    out.push(s('line', { x1: x, x2: x, y1: Hb, y2: Hb + 4, class: 'ln thr', 'stroke-width': 1 }));
    if (x > lw + 6 && x < width - 6) out.push(text(x, Hb + 15, hh(T(i)), 9.5, h === 0 ? 't-ink' : 't-ink3', 'middle', h === 0 ? 600 : 400));
    if (h === 0 && x > lw + 14 && x < lw + PW - 14) out.push(text(x, Hb + 28, dayDate(T(i)).split(' ').slice(0, 2).join(' '), 9.5, 't-ink2', 'middle', 600));
  }
  const ni = idx(generatedAt);
  if (ni >= i0 && ni <= i1) {
    const x = X(ni);
    out.push(s('line', { x1: x, x2: x, y1: 18, y2: Hb + 34, class: 'ln ink', 'stroke-width': 1.25 }));
    out.push(s('rect', { x: x - 4, y: Hb + 34, width: 66, height: 16, rx: 8, class: 'f-ink' }));
    out.push(text(x + 29, Hb + 45.2, `Now ${hhmm(generatedAt)}`, 9.5, 't-bg', 'middle', 600));
  }
  svg.append(...out);
  return svg;
}

export function matrixLegend(): HTMLElement {
  const icon = (...kids: SVGElement[]) => s('svg', { width: 20, height: 14, viewBox: '0 0 20 14', 'aria-hidden': 'true' }, ...kids);
  const item = (svg: SVGSVGElement, label: string) => el('span', { class: 'mx-key' }, svg, label);
  return el(
    'div',
    { class: 'mx-legend' },
    item(icon(s('circle', { cx: 10, cy: 7, r: 2.5, class: 'f-ink' })), 'yours'),
    item(icon(s('circle', { cx: 10, cy: 7, r: 3.4, class: 'mx-closest' })), 'storm passes closest'),
    item(icon(s('path', { d: 'M1,10 V5 H19 V10', class: 'mx-prev' })), 'worst window in the earlier forecast'),
    item(icon(s('rect', { x: 3, y: 2, width: 14, height: 10, class: 'mx-changed up' })), 'hours now at a higher level'),
    item(icon(s('rect', { x: 3, y: 2, width: 14, height: 10, class: 'mx-changed down' })), 'hours now at a lower level'),
    item(icon(s('rect', { x: 5.5, y: 2.5, width: 9, height: 9, rx: 2, class: 'f-mms-orange' })), 'MMS alert level for the atoll'),
    item(icon(s('line', { x1: 2, x2: 18, y1: 7, y2: 7, class: 'ln thr', 'stroke-width': 1.5 })), 'thin line: how much earlier or later it could be (10–90%)'),
  );
}
