// Storm category scales. A category comes from one number, the maximum sustained wind near the
// centre, on the scale of the agency that issued it, with that agency's averaging period.
// Categories are never converted between agencies.
//
// IMD (RSMC New Delhi), 3-minute wind; MFR (RSMC La Réunion), 10-minute wind;
// JTWC, 1-minute wind (Saffir-Simpson above 64 kt). Thresholds in knots, lower bounds inclusive.
// IMD: D 17–27, DD 28–33, CS 34–47, SCS 48–63, VSCS 64–89, ESCS 90–119, SuCS ≥ 120.
// MFR: TD 28–33, MTS 34–47, STS 48–63, TC 64–89, ITC 90–115, VITC ≥ 116.

export type Agency = 'IMD' | 'MFR' | 'JTWC';

export interface Category {
  agency: Agency;
  code: string;
  name: string;
  minKt: number;
  maxKt: number | null;
}

const KT = 1.852;

const SCALES: Record<Agency, Omit<Category, 'agency'>[]> = {
  IMD: [
    { code: 'LOW', name: 'Low pressure area', minKt: 0, maxKt: 16 },
    { code: 'D', name: 'Depression', minKt: 17, maxKt: 27 },
    { code: 'DD', name: 'Deep Depression', minKt: 28, maxKt: 33 },
    { code: 'CS', name: 'Cyclonic Storm', minKt: 34, maxKt: 47 },
    { code: 'SCS', name: 'Severe Cyclonic Storm', minKt: 48, maxKt: 63 },
    { code: 'VSCS', name: 'Very Severe Cyclonic Storm', minKt: 64, maxKt: 89 },
    { code: 'ESCS', name: 'Extremely Severe Cyclonic Storm', minKt: 90, maxKt: 119 },
    { code: 'SUCS', name: 'Super Cyclonic Storm', minKt: 120, maxKt: null },
  ],
  MFR: [
    { code: 'DIST', name: 'Tropical Disturbance', minKt: 0, maxKt: 27 },
    { code: 'TD', name: 'Tropical Depression', minKt: 28, maxKt: 33 },
    { code: 'MTS', name: 'Moderate Tropical Storm', minKt: 34, maxKt: 47 },
    { code: 'STS', name: 'Severe Tropical Storm', minKt: 48, maxKt: 63 },
    { code: 'TC', name: 'Tropical Cyclone', minKt: 64, maxKt: 89 },
    { code: 'ITC', name: 'Intense Tropical Cyclone', minKt: 90, maxKt: 115 },
    { code: 'VITC', name: 'Very Intense Tropical Cyclone', minKt: 116, maxKt: null },
  ],
  JTWC: [
    { code: 'TD', name: 'Tropical Depression', minKt: 0, maxKt: 33 },
    { code: 'TS', name: 'Tropical Storm', minKt: 34, maxKt: 63 },
    { code: 'C1', name: 'Category 1', minKt: 64, maxKt: 82 },
    { code: 'C2', name: 'Category 2', minKt: 83, maxKt: 95 },
    { code: 'C3', name: 'Category 3', minKt: 96, maxKt: 112 },
    { code: 'C4', name: 'Category 4', minKt: 113, maxKt: 136 },
    { code: 'C5', name: 'Category 5', minKt: 137, maxKt: null },
  ],
};

export const AVERAGING_MIN: Record<Agency, number> = { IMD: 3, MFR: 10, JTWC: 1 };

/** Category for a wind in knots on an agency's own scale. Winds are rounded to whole knots first. */
export function categorize(agency: Agency, windKt: number): Category {
  const w = Math.round(windKt);
  const scale = SCALES[agency];
  for (let i = scale.length - 1; i >= 0; i--) if (w >= scale[i].minKt) return { agency, ...scale[i] };
  return { agency, ...scale[0] };
}

export function scale(agency: Agency): Category[] {
  return SCALES[agency].map((c) => ({ agency, ...c }));
}

export const ktToKmh = (kt: number) => kt * KT;


/** Index of each point where the category changes from the previous one. */
/** `code`, when given, is the category the agency stated for that time, and is used as stated. */
export function categoryChanges(agency: Agency, winds: { t: number; kt: number; code?: string }[]): { t: number; from: Category; to: Category }[] {
  const out: { t: number; from: Category; to: Category }[] = [];
  const cat = (w: { kt: number; code?: string }) => (w.code ? scale(agency).find((c) => c.code === w.code) : undefined) ?? categorize(agency, w.kt);
  for (let i = 1; i < winds.length; i++) {
    const a = cat(winds[i - 1]);
    const b = cat(winds[i]);
    if (a.code !== b.code) out.push({ t: winds[i].t, from: a, to: b });
  }
  return out;
}

/** Rapid intensification: a rise of at least 30 kt (~55 km/h) within 24 h. */
export function rapidIntensification(winds: { t: number; kt: number }[]): { start: number; end: number; riseKt: number }[] {
  const out: { start: number; end: number; riseKt: number }[] = [];
  for (let i = 0; i < winds.length; i++)
    for (let j = i + 1; j < winds.length && winds[j].t - winds[i].t <= 24 * 3600; j++) {
      const rise = winds[j].kt - winds[i].kt;
      if (rise >= 30) {
        out.push({ start: winds[i].t, end: winds[j].t, riseKt: rise });
        break;
      }
    }
  return out;
}
