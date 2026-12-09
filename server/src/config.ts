// The only place process.env is read. Validated once at startup.
import { z } from 'zod';

const Env = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  HOST: z.string().default('127.0.0.1'),
  DATA_DIR: z.string().min(1).default(new URL('../../data/', import.meta.url).pathname),
  // Owner sign-in passphrase. Without it the owner screens stay locked. Length is the owner's
  // choice (a short one was chosen knowingly); the sign-in rate limit is the guard.
  // An empty value (as left in .env.example) means not set.
  OWNER_PASSPHRASE: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional()),
  // Number of reverse-proxy hops in front of the app (0 when exposed directly).
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
  // Origins allowed to call the API cross-origin; normally none (same-origin only).
  CORS_ORIGINS: z
    .string()
    .default('')
    .transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean)),
  // Set to 0 only when testing over plain http on a non-localhost address.
  SECURE_COOKIES: z.enum(['0', '1']).default('1').transform((v) => v === '1'),
  INSTANCE_ID: z.string().default(`${process.pid}-${Math.random().toString(36).slice(2, 8)}`),
});

const env = Env.parse(process.env);

export const config = {
  port: env.PORT,
  host: env.HOST,
  dataDir: env.DATA_DIR,
  ownerPassphrase: env.OWNER_PASSPHRASE,
  trustProxy: env.TRUST_PROXY,
  corsOrigins: env.CORS_ORIGINS,
  secureCookies: env.SECURE_COOKIES,
  instanceId: env.INSTANCE_ID,
  userAgent: 'maldives-storm-safety/0.1 (personal, non-commercial)',
  // Islands within one cell share a forecast request; models are 9–25 km anyway.
  cellDeg: 0.25,
  forecastHours: 120,
  stormModeKm: 500,
};

// Deterministic models from Open-Meteo; `meta` is the metadata path that gives the latest run time.
export const MODELS = [
  { id: 'ecmwf_ifs025', label: 'ECMWF IFS', meta: 'ecmwf_ifs025' },
  { id: 'ecmwf_aifs025_single', label: 'ECMWF AIFS', meta: 'ecmwf_aifs025_single' },
  { id: 'gfs_global', label: 'GFS', meta: 'ncep_gfs025' },
  { id: 'icon_global', label: 'ICON', meta: 'dwd_icon_global_native' },
  { id: 'ukmo_global_deterministic_10km', label: 'UKMO Global', meta: 'ukmo_global_deterministic_10km' },
  { id: 'jma_gsm', label: 'JMA GSM', meta: 'jma_gsm' },
  { id: 'meteofrance_arpege_world', label: 'ARPEGE', meta: 'meteofrance_arpege_world025' },
] as const;

export const WAVE_MODELS = [
  { id: 'ecmwf_wam025', label: 'ECMWF WAM', meta: 'ecmwf_wam025' },
  { id: 'meteofrance_wave', label: 'MF Wave', meta: 'meteofrance_wave' },
  { id: 'ncep_gfswave025', label: 'GFS Wave', meta: 'ncep_gfswave025' },
  // Not a wave model: the only Open-Meteo source of sea level (tide and surge).
  { id: 'meteofrance_currents', label: 'MF Currents', meta: 'meteofrance_currents' },
] as const;

export const ATMOS_VARS: Record<string, string> = {
  wind_speed_10m: 'wind',
  wind_gusts_10m: 'gust',
  wind_direction_10m: 'wdir',
  precipitation: 'rain',
  pressure_msl: 'mslp',
  cape: 'cape',
};

export const MARINE_VARS: Record<string, string> = {
  wave_height: 'hs',
  wind_wave_height: 'ws_h',
  wind_wave_period: 'ws_t',
  swell_wave_height: 'sw_h',
  swell_wave_period: 'sw_t',
  swell_wave_direction: 'sw_dir',
  sea_level_height_msl: 'sea_level',
};

export const METAR_STATIONS = ['VRMM', 'VRMG', 'VRMH', 'VRMK', 'VRMT', 'VRMD', 'VRMO', 'VRMV', 'VRDA', 'VRBK', 'VRQM'];

// IOC codes and positions as listed by the IOC station service on 9 Dec 2026
// ("male" was decommissioned in favour of "Male2").
export const TIDE_GAUGES = [
  { code: 'Male2', name: 'Malé', lat: 4.1874556, lon: 73.5251889 },
  { code: 'ganm', name: 'Gan', lat: -0.6878056, lon: 73.1520278 },
  { code: 'hani', name: 'Hanimaadhoo', lat: 6.7667, lon: 73.1667 },
];

// km/h, mm/h, m
export const THRESHOLDS = {
  windAttention: 50,
  gale: 63,
  severe: 90,
  hurricane: 118,
  heavyRain: 10,
  boatsWind: 40,
  boatsWave: 2.5,
};
