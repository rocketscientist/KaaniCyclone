// Times are stored as UTC epoch seconds everywhere. Maldives time (MVT) is UTC+5 with no DST,
// so display conversion is a fixed offset.

export const MVT_OFFSET_S = 5 * 3600;
export const HOUR = 3600;

export const nowS = () => Math.floor(Date.now() / 1000);

/** Parse an ISO time that is known to be UTC even when it lacks a zone suffix (Open-Meteo with timezone=GMT). */
export function parseUtc(iso: string): number {
  const s = /[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`;
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) throw new Error(`bad time ${iso}`);
  return Math.floor(ms / 1000);
}

export const isoUtc = (s: number) => new Date(s * 1000).toISOString().replace('.000Z', 'Z');

/** Lead time in whole hours between a run's initialisation and a valid time. */
export const leadHours = (runTime: number, validTime: number) => Math.round((validTime - runTime) / HOUR);

/** Parse an ATCF/JTWC "YYYYMMDDHH" date-time group (UTC). */
export function parseYmdh(s: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})$/.exec(s.trim());
  if (!m) throw new Error(`bad YYYYMMDDHH ${s}`);
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4]) / 1000;
}

/** MVT wall-clock parts for display. */
export function mvtParts(s: number) {
  const d = new Date((s + MVT_OFFSET_S) * 1000);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), dow: d.getUTCDay() };
}
