import { readdirSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { readArchive, archiveToCsv, type HistoricalArchive } from './archive.js';
import { joinCandlesWithFunding, joinedFundingToCsv } from './funding-join.js';
import { resampleCandles } from './resample.js';
import {
  isSupportedInterval, normaliseCoin, parseTimestampMs, toJsonl, type SupportedInterval,
} from './utils.js';

export interface ArchiveServerOptions {
  /** Origins allowed to read the API from a browser, for example a local dashboard. */
  corsOrigins?: readonly string[];
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

interface Entry {
  id: string;
  archive: HistoricalArchive;
}

function integer(value: string | null, fallback: number, name: string, min: number, max: number): number {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value)) throw new HttpError(400, name + ' must be an integer between ' + min + ' and ' + max + '.');
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new HttpError(400, name + ' must be an integer between ' + min + ' and ' + max + '.');
  }
  return n;
}

function bool(value: string | null, name: string): boolean {
  if (value === null || value === 'false') return false;
  if (value === 'true') return true;
  throw new HttpError(400, name + ' must be true or false.');
}

/** Creates a read-only HTTP server for archives stored directly in one directory. */
export function createArchiveServer(directory: string, options: ArchiveServerOptions = {}): Server {
  const root = resolve(directory);
  const cache = new Map<string, { signature: string; archive: HistoricalArchive }>();
  const cors = new Set(options.corsOrigins ?? []);

  function load(): Entry[] {
    const files = readdirSync(root, { withFileTypes: true })
      .filter((f) => f.isFile() && f.name.endsWith('.archive.json'))
      .map((f) => f.name)
      .sort();
    const present = new Set(files);
    for (const name of cache.keys()) if (!present.has(name)) cache.delete(name);
    return files.map((id) => {
      const path = join(root, id);
      const stat = statSync(path);
      const signature = [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
      let cached = cache.get(id);
      if (!cached || cached.signature !== signature) {
        try {
          cached = { signature, archive: readArchive(path) };
        } catch {
          throw new HttpError(500, 'Cannot read archive ' + id + '.');
        }
        cache.set(id, cached);
      }
      return { id, archive: cached.archive };
    });
  }

  function find(entries: Entry[], params: URLSearchParams, kind: 'candles' | 'funding', network: string, coin: string): Entry {
    const interval = params.get('interval') ?? '1h';
    const matches = entries.filter(({ archive: a }) =>
      a.network === network && a.coin === coin && a.kind === kind
      && (a.kind !== 'candles' || a.interval === interval));
    if (matches.length === 0) throw new HttpError(404, 'No matching ' + kind + ' archive for ' + coin + '.');
    if (matches.length > 1) throw new HttpError(409, 'Several archives contain the same series for ' + coin + '.');
    return matches[0]!;
  }

  function handle(req: IncomingMessage, res: ServerResponse): void {
    const send = (status: number, body: string, type = 'application/json; charset=utf-8'): void => {
      res.writeHead(status, {
        'Content-Type': type,
        'Content-Length': Buffer.byteLength(body),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    const json = (status: number, value: unknown): void => send(status, JSON.stringify(value) + '\n');

    try {
      const host = req.headers.host ?? '';
      const match = /^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.exec(host);
      if (!match) throw new HttpError(403, 'Only local host names are allowed.');
      const origin = req.headers.origin;
      if (origin !== undefined) {
        res.setHeader('Vary', 'Origin');
        if (origin !== 'http://' + host && !cors.has(origin)) {
          throw new HttpError(403, 'This browser origin is not allowed.');
        }
        if (cors.has(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
      }
      if (req.method === 'OPTIONS' && origin !== undefined) {
        res.writeHead(204, {
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        });
        res.end();
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD, OPTIONS');
        throw new HttpError(405, 'This API is read-only.');
      }
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        throw new HttpError(400, 'Invalid request URL.');
      }
      const path = url.pathname;
      const p = url.searchParams;
      const allowed = new Set([
        'from', 'to', 'limit', 'offset', 'order', 'format', 'includeOpen', 'resample',
        'coin', 'network', 'interval', 'kind', 'requireComplete',
      ]);
      for (const key of p.keys()) {
        if (!allowed.has(key)) throw new HttpError(400, 'Unknown query parameter ' + key + '.');
        if (p.getAll(key).length > 1) throw new HttpError(400, 'Repeated query parameter ' + key + '.');
        if (p.get(key) === '') throw new HttpError(400, 'Query parameter ' + key + ' must not be empty.');
      }

      if (path === '/') {
        json(200, {
          name: 'hyperliquid-historical-data',
          endpoints: ['/health', '/archives', '/archives/:id', '/data', '/candles-funding'],
        });
        return;
      }
      if (path === '/health') {
        json(200, { status: 'ok' });
        return;
      }
      if (path !== '/archives' && path !== '/data' && path !== '/candles-funding' && !path.startsWith('/archives/')) {
        throw new HttpError(404, 'Endpoint not found.');
      }
      const entries = load();
      if (path === '/archives') {
        json(200, {
          archives: entries.map(({ id, archive: a }) => {
            const times = a.kind === 'candles' ? a.rows.map((r) => r.t) : a.rows.map((r) => r.time);
            return {
              id,
              url: '/archives/' + encodeURIComponent(id),
              network: a.network,
              coin: a.coin,
              kind: a.kind,
              interval: a.kind === 'candles' ? a.interval : null,
              rows: a.rows.length,
              firstTime: times[0] ?? null,
              lastTime: times[times.length - 1] ?? null,
              updatedAt: a.updatedAt,
            };
          }),
        });
        return;
      }

      const network = p.get('network') ?? 'mainnet';
      if (network !== 'mainnet' && network !== 'testnet') throw new HttpError(400, 'network must be mainnet or testnet.');
      const interval = p.get('interval') ?? '1h';
      if (!isSupportedInterval(interval)) throw new HttpError(400, 'Unsupported interval ' + interval + '.');
      let entry: Entry;
      if (path.startsWith('/archives/')) {
        let id: string;
        try {
          id = decodeURIComponent(path.slice('/archives/'.length));
        } catch {
          throw new HttpError(400, 'Invalid archive identifier.');
        }
        const found = entries.find((e) => e.id === id);
        if (!found) throw new HttpError(404, 'Archive not found.');
        entry = found;
      } else {
        const rawCoin = p.get('coin');
        if (!rawCoin || !rawCoin.trim()) throw new HttpError(400, 'coin is required.');
        const kind = path === '/candles-funding' ? 'candles' : (p.get('kind') ?? 'candles');
        if (kind !== 'candles' && kind !== 'funding') throw new HttpError(400, 'kind must be candles or funding.');
        if (path === '/candles-funding' && p.has('kind') && p.get('kind') !== 'candles') {
          throw new HttpError(400, '/candles-funding requires candle data.');
        }
        entry = find(entries, p, kind, network, normaliseCoin(rawCoin));
      }

      const limit = integer(p.get('limit'), 100, 'limit', 1, 10_000);
      const offset = integer(p.get('offset'), 0, 'offset', 0, Number.MAX_SAFE_INTEGER);
      const order = p.get('order') ?? 'asc';
      if (order !== 'asc' && order !== 'desc') throw new HttpError(400, 'order must be asc or desc.');
      const format = p.get('format') ?? 'json';
      if (!['json', 'jsonl', 'csv'].includes(format)) throw new HttpError(400, 'format must be json, jsonl or csv.');
      const includeOpen = bool(p.get('includeOpen'), 'includeOpen');
      const requireComplete = bool(p.get('requireComplete'), 'requireComplete');
      const timestamp = (name: string): number | undefined => {
        const value = p.get(name);
        if (value === null) return undefined;
        try {
          return parseTimestampMs(value);
        } catch {
          throw new HttpError(400, 'Invalid timestamp for ' + name + '.');
        }
      };
      const from = timestamp('from');
      const to = timestamp('to');
      if ((from ?? -Infinity) > (to ?? Infinity)) throw new HttpError(400, 'from must not be later than to.');
      let resample: SupportedInterval | undefined;
      const rawResample = p.get('resample');
      if (rawResample !== null) {
        if (!isSupportedInterval(rawResample)) throw new HttpError(400, 'Unsupported resample interval ' + rawResample + '.');
        resample = rawResample;
      }
      const within = (time: number): boolean => time >= (from ?? -Infinity) && time <= (to ?? Infinity);
      const a = entry.archive;
      let csv: (page: unknown[]) => string;
      let result: HistoricalArchive | undefined;

      if (path === '/candles-funding') {
        const funding = find(entries, p, 'funding', a.network, a.coin).archive;
        let joined;
        try {
          joined = joinCandlesWithFunding(a, funding, { from, to, resample, includeOpen, requireComplete });
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : String(error));
        }
        const rows = order === 'desc' ? [...joined.rows].reverse() : joined.rows;
        const page = rows.slice(offset, offset + limit);
        csv = () => joinedFundingToCsv(page);
        respond(page, rows.length, { network: a.network, coin: a.coin, kind: 'candles-funding', interval: joined.interval });
        return;
      }
      if (p.has('requireComplete')) throw new HttpError(400, 'requireComplete is only supported by /candles-funding.');

      try {
        if (a.kind === 'candles') {
          const snapshot = Date.parse(a.updatedAt);
          if (!Number.isFinite(snapshot)) throw new HttpError(500, 'Archive has an invalid updatedAt timestamp.');
          let rows = a.rows.filter((r) => includeOpen || r.T < snapshot);
          let target = a.interval;
          if (resample !== undefined) {
            const complete = resampleCandles(rows, a.interval, resample).candles;
            if (includeOpen) {
              const all = resampleCandles(rows, a.interval, resample, { includeIncomplete: true }).candles;
              const completed = new Set(complete.map((r) => r.t));
              const openTimes = rows.filter((r) => r.T >= snapshot);
              rows = all.filter((r) => completed.has(r.t) || openTimes.some((o) => o.t >= r.t && o.t <= r.T));
            } else {
              rows = complete;
            }
            target = resample;
          }
          result = { ...a, interval: target, rows: rows.filter((r) => within(r.t)) };
          if (order === 'desc') result.rows.reverse();
          const filtered = result;
          csv = (page) => archiveToCsv({
            ...filtered,
            kind: 'candles',
            interval: target,
            rows: page as Extract<HistoricalArchive, { kind: 'candles' }>['rows'],
          });
        } else {
          if (resample !== undefined) throw new HttpError(400, 'Only candle archives can be resampled.');
          const rows = a.rows.filter((r) => within(r.time));
          result = { ...a, rows: order === 'desc' ? rows.reverse() : rows };
          const filtered = result;
          csv = (page) => archiveToCsv({
            ...filtered,
            kind: 'funding',
            rows: page as Extract<HistoricalArchive, { kind: 'funding' }>['rows'],
          });
        }
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
      const data = result.rows;
      const page = data.slice(offset, offset + limit);
      respond(page, data.length, {
        network: a.network, coin: a.coin, kind: a.kind,
        interval: result.kind === 'candles' ? result.interval : null,
      });

      function respond(
        pageRows: unknown[], total: number,
        metadata: { network: string; coin: string; kind: string; interval: string | null },
      ): void {
        if (format === 'csv') send(200, csv(pageRows), 'text/csv; charset=utf-8');
        else if (format === 'jsonl') send(200, toJsonl(pageRows), 'application/x-ndjson; charset=utf-8');
        else {
          const next = offset + pageRows.length;
          json(200, {
            ...metadata,
            total,
            limit,
            offset,
            nextOffset: next < total ? next : null,
            rows: pageRows,
          });
        }
      }
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof HttpError) json(error.status, { error: error.message });
      else json(500, { error: 'Unable to read the archive directory.' });
    }
  }

  return createServer(handle);
}

export const SERVE_HELP = [
  'Local REST API:',
  '  serve [directory]      Serve saved archives read-only on 127.0.0.1 (default: ./data/archives)',
  '                         --port <number> (default: 8787), --cors-origin <origin> (comma separated)',
  '',
].join('\n');

export async function runServeCli(flags: Map<string, string | boolean>, files: readonly string[]): Promise<void> {
  for (const [key, value] of flags) {
    if (!['port', 'cors-origin'].includes(key)) throw new Error('Unknown flag --' + key + ' for serve.');
    if (typeof value !== 'string' || value.trim() === '') throw new Error('Flag --' + key + ' requires a value.');
  }
  if (files.length > 1) throw new Error('serve accepts at most one archive directory.');
  const directory = resolve(files[0] ?? './data/archives');
  if (!statSync(directory).isDirectory()) throw new Error('serve requires an archive directory.');
  const port = integer(typeof flags.get('port') === 'string' ? flags.get('port') as string : null, 8787, '--port', 0, 65535);
  const corsOrigins: string[] = [];
  const rawCors = flags.get('cors-origin');
  if (typeof rawCors === 'string') {
    for (const value of rawCors.split(',')) {
      const url = new URL(value.trim());
      if (!['http:', 'https:'].includes(url.protocol) || url.origin !== value.trim()) {
        throw new Error('--cors-origin must contain HTTP or HTTPS origins without paths.');
      }
      corsOrigins.push(url.origin);
    }
  }
  const server = createArchiveServer(directory, { corsOrigins });
  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      done();
    });
  });
  const address = server.address();
  if (address && typeof address !== 'string') {
    console.error('Serving historical data from ' + directory + ' at http://127.0.0.1:' + address.port);
  }
  const stop = (): void => {
    server.close();
    server.closeAllConnections();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
