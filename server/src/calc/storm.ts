// Storm-relative calculations from an official advisory: hourly track, forward motion,
// closest approach to a place, and when the place falls inside the 34/50/64-kt wind radii.
import { bearingDeg, distanceKm, lerpPos, quadrantOf, type LatLon } from '../geo.ts';
import type { Radii } from '../sources/jtwc.ts';

const NM = 1.852;

export interface AdvPoint {
  tau: number;
  validTime: number;
  lat: number;
  lon: number;
  vmaxKt: number | null;
  radii: Radii;
}

export interface HourPoint extends LatLon {
  t: number;
  vmaxKt: number | null;
  radiiKm: Record<'34' | '50' | '64', Record<'NE' | 'SE' | 'SW' | 'NW', number>>;
}

const QS = ['NE', 'SE', 'SW', 'NW'] as const;
const LEVELS = ['34', '50', '64'] as const;

function radiiKm(r: Radii) {
  const out = {} as HourPoint['radiiKm'];
  for (const k of LEVELS) {
    out[k] = { NE: 0, SE: 0, SW: 0, NW: 0 };
    for (const q of QS) out[k][q] = (r[k]?.[q] ?? 0) * NM;
  }
  return out;
}

/** Hourly track by linear interpolation between advisory points (radii interpolated too). */
export function hourlyTrack(points: AdvPoint[]): HourPoint[] {
  const pts = [...points].sort((a, b) => a.validTime - b.validTime);
  const out: HourPoint[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const ra = radiiKm(a.radii);
    const rb = radiiKm(b.radii);
    const steps = Math.round((b.validTime - a.validTime) / 3600);
    for (let s = 0; s < steps; s++) {
      const f = s / steps;
      const r = {} as HourPoint['radiiKm'];
      for (const k of LEVELS) {
        r[k] = { NE: 0, SE: 0, SW: 0, NW: 0 };
        for (const q of QS) r[k][q] = ra[k][q] + (rb[k][q] - ra[k][q]) * f;
      }
      const vmax = a.vmaxKt !== null && b.vmaxKt !== null ? a.vmaxKt + (b.vmaxKt - a.vmaxKt) * f : a.vmaxKt;
      out.push({ t: a.validTime + s * 3600, ...lerpPos(a, b, f), vmaxKt: vmax, radiiKm: r });
    }
  }
  const last = pts[pts.length - 1];
  if (last) out.push({ t: last.validTime, lat: last.lat, lon: last.lon, vmaxKt: last.vmaxKt, radiiKm: radiiKm(last.radii) });
  return out;
}

/** Forward speed (km/h) and direction of travel between two fixes. */
export function motion(a: { t: number } & LatLon, b: { t: number } & LatLon): { kmh: number; bearing: number } | null {
  const dt = (b.t - a.t) / 3600;
  if (dt <= 0) return null;
  return { kmh: distanceKm(a, b) / dt, bearing: bearingDeg(a, b) };
}

export function closestApproach(track: HourPoint[], place: LatLon): { t: number; km: number; bearingFromPlace: number } | null {
  let best: { t: number; km: number; bearingFromPlace: number } | null = null;
  for (const p of track) {
    const km = distanceKm(place, p);
    if (!best || km < best.km) best = { t: p.t, km, bearingFromPlace: bearingDeg(place, p) };
  }
  return best;
}

/**
 * Hours when the place lies inside the storm's wind radius for a threshold (34, 50 or 64 kt),
 * using the radius of the quadrant the place is in. Returns contiguous windows.
 */
export function windowsInsideRadius(track: HourPoint[], place: LatLon, level: '34' | '50' | '64'): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let cur: { start: number; end: number } | null = null;
  for (const p of track) {
    const r = p.radiiKm[level][quadrantOf(p, place)];
    const inside = r > 0 && distanceKm(p, place) <= r;
    if (inside) {
      if (cur) cur.end = p.t;
      else cur = { start: p.t, end: p.t };
    } else if (cur) {
      out.push(cur);
      cur = null;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Distance series (km) from a place to the storm centre along a track. */
export function distanceSeries(track: HourPoint[], place: LatLon): { t: number; km: number }[] {
  return track.map((p) => ({ t: p.t, km: distanceKm(place, p) }));
}
