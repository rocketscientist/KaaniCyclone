// Hardened fetch for untrusted remote sources: https only, allow-listed hosts, timeout,
// response size cap, redirects re-checked against the allow-list. Responses are returned
// as text; callers parse them as data and never execute them.
import type { ReadableStreamReadResult } from 'node:stream/web';
import { config } from './config.ts';

const ALLOWED_HOSTS = new Set([
  'api.open-meteo.com',
  'marine-api.open-meteo.com',
  'single-runs-api.open-meteo.com',
  'ensemble-api.open-meteo.com',
  'interlink.meteorology.gov.mv',
  'hurricanes.ral.ucar.edu',
  'data.ecmwf.int',
  'view.eumetsat.int',
  'aviationweather.gov',
  'www.ioc-sealevelmonitoring.org',
  'www.metoc.navy.mil',
  'dss.imd.gov.in',
  'rsmcnewdelhi.imd.gov.in',
  'tropic.ssec.wisc.edu',
  's3.amazonaws.com',
]);

export function allowHost(host: string): void {
  ALLOWED_HOSTS.add(host.toLowerCase());
}

export class FetchError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

export async function fetchText(url: string, opts?: Parameters<typeof fetchBytes>[1]): Promise<string> {
  return new TextDecoder('utf-8').decode(await fetchBytes(url, opts));
}

export async function fetchBytes(
  url: string,
  opts: { timeoutMs?: number; maxBytes?: number; headers?: Record<string, string> } = {},
): Promise<Uint8Array> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const maxBytes = opts.maxBytes ?? 20 * 1024 * 1024;
  let current = new URL(url);
  for (let hop = 0; hop < 4; hop++) {
    if (current.protocol !== 'https:') throw new FetchError(`refused non-https url ${current.protocol}`);
    if (!ALLOWED_HOSTS.has(current.hostname.toLowerCase())) throw new FetchError(`refused host ${current.hostname}`);
    const res = await fetch(current, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': config.userAgent, accept: '*/*', ...opts.headers },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel();
      if (!loc) throw new FetchError('redirect without location', res.status);
      current = new URL(loc, current);
      continue;
    }
    if (!res.ok) {
      // APIs state the reason for a refusal in the body; keep its start (one chunk, never more).
      let reason = '';
      if (res.status < 500 && res.body) {
        const reader = res.body.getReader();
        const { value } = (await reader.read()) as ReadableStreamReadResult<Uint8Array>;
        reason = value ? new TextDecoder('utf-8').decode(value.subarray(0, 300)).replace(/\s+/g, ' ').trim() : '';
        await reader.cancel();
      } else await res.body?.cancel();
      throw new FetchError(`HTTP ${res.status} from ${current.hostname}${reason ? `: ${reason}` : ''}`, res.status);
    }
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > maxBytes) {
      await res.body?.cancel();
      throw new FetchError(`response too large (${declared} bytes)`);
    }
    // Stream with a running size check so a lying content-length can't exhaust memory.
    if (!res.body) return new Uint8Array(0);
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = (await reader.read()) as ReadableStreamReadResult<Uint8Array>;
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new FetchError(`response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  }
  throw new FetchError('too many redirects');
}

export async function fetchJson<T = unknown>(url: string, opts?: Parameters<typeof fetchText>[1]): Promise<T> {
  const text = await fetchText(url, opts);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new FetchError(`invalid JSON from ${new URL(url).hostname}`);
  }
}
