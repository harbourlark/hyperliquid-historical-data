import { randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Candle, FundingHistory } from '@siebly/hyperliquid-api';
import {
  createRestClient, fetchHistoricalCandles, fetchHistoricalFunding,
  type CandleSource, type FundingSource,
} from './fetchers.js';
import { detectCandleGaps, detectFundingGaps, intervalBucketing } from './quality.js';
import {
  INTERVAL_MS, candlesToCsv, dedupeAndSortCandles, dedupeAndSortFunding,
  fundingToCsv, isSupportedInterval, normaliseCoin,
  type SupportedInterval,
} from './utils.js';

interface ArchiveMetadata {
  schemaVersion: 1;
  network: 'mainnet' | 'testnet';
  coin: string;
  updatedAt: string;
}

export type CandleArchive = ArchiveMetadata & {
  kind: 'candles';
  interval: SupportedInterval;
  rows: Candle[];
};
export type FundingArchive = ArchiveMetadata & {
  kind: 'funding';
  rows: FundingHistory[];
};
export type HistoricalArchive = CandleArchive | FundingArchive;
export type ArchiveKind = HistoricalArchive['kind'];

export interface SyncOptions {
  coins: readonly string[];
  kind: ArchiveKind;
  interval: SupportedInterval;
  /** Initial lookback start. Also used to backfill an existing archive when backfill is true. */
  startTime: number;
  endTime: number;
  backfill?: boolean;
  testnet?: boolean;
  outDir: string;
  write: boolean;
  /** Store only candles that have closed by endTime. */
  closedOnly?: boolean;
  /** Request previously missing internal intervals again. */
  repairGaps?: boolean;
  /** Also write a CSV copy alongside each archive. */
  csv?: boolean;
  client?: CandleSource & FundingSource;
}

export interface SyncRange {
  startTime: number;
  endTime: number;
}

export interface SyncCoinResult {
  coin: string;
  file: string;
  csvFile: string | null;
  ranges: SyncRange[];
  previousRows: number;
  added: number;
  updated: number;
  removed: number;
  totalRows: number;
  firstTime: string | null;
  lastTime: string | null;
  missing: number;
  written: boolean;
  error?: string;
}

export interface SyncResult {
  network: 'mainnet' | 'testnet';
  kind: ArchiveKind;
  interval: SupportedInterval;
  mode: 'live' | 'dry-run';
  coins: SyncCoinResult[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
}

function isDecimal(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value));
}

function isCandle(value: unknown): value is Candle {
  return isObject(value)
    && isTime(value.t) && isTime(value.T) && value.T >= value.t
    && typeof value.s === 'string'
    && typeof value.i === 'string' && isSupportedInterval(value.i)
    && isDecimal(value.o) && isDecimal(value.h) && isDecimal(value.l) && isDecimal(value.c)
    && isDecimal(value.v)
    && typeof value.n === 'number' && Number.isFinite(value.n);
}

function isFunding(value: unknown): value is FundingHistory {
  return isObject(value)
    && isTime(value.time) && typeof value.coin === 'string'
    && isDecimal(value.fundingRate) && isDecimal(value.premium);
}

function parseArchive(value: unknown, file: string): HistoricalArchive {
  const fail = (): never => {
    throw new Error('Invalid archive ' + file + '. The existing file was not changed.');
  };
  if (!isObject(value) || value.schemaVersion !== 1
    || (value.network !== 'mainnet' && value.network !== 'testnet')
    || typeof value.coin !== 'string' || typeof value.updatedAt !== 'string'
    || !Array.isArray(value.rows)) return fail();

  const meta: ArchiveMetadata = {
    schemaVersion: 1,
    network: value.network,
    coin: value.coin,
    updatedAt: value.updatedAt,
  };
  if (value.kind === 'candles' && typeof value.interval === 'string' && isSupportedInterval(value.interval)) {
    const interval = value.interval;
    const rows: Candle[] = [];
    for (const row of value.rows) {
      if (!isCandle(row) || row.s !== meta.coin || row.i !== interval) return fail();
      rows.push(row);
    }
    return { ...meta, kind: 'candles', interval, rows: dedupeAndSortCandles(rows) };
  }
  if (value.kind === 'funding') {
    const rows: FundingHistory[] = [];
    for (const row of value.rows) {
      if (!isFunding(row) || row.coin !== meta.coin) return fail();
      rows.push(row);
    }
    return { ...meta, kind: 'funding', rows: dedupeAndSortFunding(rows) };
  }
  return fail();
}

export function readArchive(file: string): HistoricalArchive {
  const content = readFileSync(file, 'utf8');
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new Error('Invalid archive ' + file + ': not valid JSON. The existing file was not changed.');
  }
  return parseArchive(value, file);
}

export function archiveFileName(
  kind: ArchiveKind, coin: string, interval: SupportedInterval, testnet = false,
): string {
  const encoded = [...Buffer.from(normaliseCoin(coin))].map((byte) => {
    const ch = String.fromCharCode(byte);
    return /[A-Za-z0-9-]/.test(ch) ? ch : '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }).join('');
  return [encoded, testnet ? 'testnet' : 'mainnet', kind === 'candles' ? 'candles_' + interval : 'funding'].join('_') + '.archive.json';
}

/** Replaces a file atomically so an interrupted write leaves the previous version intact. */
export function writeFileAtomic(file: string, content: string): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, '.' + basename(file) + '.' + randomUUID() + '.tmp');
  let fd: number | undefined;
  try {
    fd = openSync(temp, 'wx', 0o644);
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, file);
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(temp)) unlinkSync(temp);
  }
}

function intervalStart(time: number, interval: SupportedInterval): number {
  const { bucket, bucketToMs } = intervalBucketing(interval);
  return bucketToMs(bucket(time));
}

function mergeRanges(ranges: readonly SyncRange[]): SyncRange[] {
  const sorted = ranges.filter((r) => r.startTime < r.endTime)
    .map((r) => ({ ...r }))
    .sort((a, b) => a.startTime - b.startTime);
  const merged: SyncRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.startTime <= last.endTime + 1) {
      last.endTime = Math.max(last.endTime, range.endTime);
    } else {
      merged.push(range);
    }
  }
  return merged;
}

function rowTimes(archive: HistoricalArchive | undefined): number[] {
  if (!archive) return [];
  return archive.kind === 'candles'
    ? archive.rows.map((r) => r.t)
    : archive.rows.map((r) => r.time);
}

function planRanges(existing: HistoricalArchive | undefined, options: SyncOptions): SyncRange[] {
  const times = rowTimes(existing);
  const initialStart = options.kind === 'candles'
    ? intervalStart(options.startTime, options.interval)
    : options.startTime;
  if (!existing || times.length === 0) {
    return [{ startTime: initialStart, endTime: options.endTime }];
  }

  const first = times[0]!;
  const last = times[times.length - 1]!;
  const ranges: SyncRange[] = [{ startTime: last, endTime: options.endTime }];

  if (options.backfill && initialStart < first) {
    ranges.push({ startTime: initialStart, endTime: first });
  }

  if (options.repairGaps) {
    const step = existing.kind === 'candles' ? INTERVAL_MS[existing.interval] : INTERVAL_MS['1h'];
    const bucket = existing.kind === 'candles'
      ? intervalBucketing(existing.interval).bucket
      : (time: number) => Math.floor((time + step / 2) / step);
    for (let i = 1; i < times.length; i += 1) {
      const previous = times[i - 1]!;
      const current = times[i]!;
      if (bucket(current) - bucket(previous) > 1) {
        ranges.push({ startTime: previous + 1, endTime: Math.min(current, options.endTime) });
      }
    }
  }
  return mergeRanges(ranges);
}

function compareRows<T>(
  previous: readonly T[], next: readonly T[], time: (row: T) => number,
): { added: number; updated: number; removed: number } {
  const before = new Map(previous.map((row) => [time(row), JSON.stringify(row)]));
  const after = new Set<number>();
  let added = 0;
  let updated = 0;
  for (const row of next) {
    const key = time(row);
    after.add(key);
    const old = before.get(key);
    if (old === undefined) added += 1;
    else if (old !== JSON.stringify(row)) updated += 1;
  }
  let removed = 0;
  for (const key of before.keys()) if (!after.has(key)) removed += 1;
  return { added, updated, removed };
}

export function archiveToCsv(archive: HistoricalArchive): string {
  return archive.kind === 'candles' ? candlesToCsv(archive.rows) : fundingToCsv(archive.rows);
}

async function syncCoin(
  coin: string, options: SyncOptions, client: CandleSource & FundingSource,
): Promise<SyncCoinResult> {
  const file = join(options.outDir, archiveFileName(options.kind, coin, options.interval, options.testnet));
  const csvFile = options.csv ? file.slice(0, -'.json'.length) + '.csv' : null;
  const network = options.testnet ? 'testnet' : 'mainnet';
  const lock = file + '.lock';
  const result: SyncCoinResult = {
    coin, file, csvFile, ranges: [], previousRows: 0, added: 0, updated: 0,
    removed: 0, totalRows: 0, firstTime: null, lastTime: null, missing: 0, written: false,
  };
  let locked = false;

  try {
    if (options.write) {
      mkdirSync(options.outDir, { recursive: true });
      let fd: number;
      try {
        fd = openSync(lock, 'wx', 0o644);
      } catch (error) {
        if (isObject(error) && error.code === 'EEXIST') {
          throw new Error('Archive is locked by ' + lock + '. If no sync is running, remove this lock file and retry.');
        }
        throw error;
      }
      locked = true;
      try {
        writeFileSync(fd, String(process.pid) + '\n');
      } finally {
        closeSync(fd);
      }
    }

    const existing = existsSync(file) ? readArchive(file) : undefined;
    if (existing && (
      existing.coin !== coin || existing.network !== network || existing.kind !== options.kind
      || (existing.kind === 'candles' && existing.interval !== options.interval)
    )) {
      throw new Error('Archive ' + file + ' belongs to a different coin, network, data type or interval. It was not changed.');
    }

    const ranges = planRanges(existing, options);
    result.ranges = ranges;
    const meta: ArchiveMetadata = {
      schemaVersion: 1, network, coin,
      updatedAt: new Date(options.endTime).toISOString(),
    };
    let next: HistoricalArchive;

    if (options.kind === 'candles') {
      const old = existing?.kind === 'candles' ? existing.rows : [];
      const fetched: Candle[] = [];
      const checked: CandleSource = {
        async getCandles(params) {
          const rows = await client.getCandles(params);
          for (const row of rows) {
            if (!isCandle(row) || row.s !== coin || row.i !== options.interval) {
              throw new Error('Unexpected candle returned for ' + coin + ' ' + options.interval + '.');
            }
          }
          return rows;
        },
      };
      for (const range of ranges) {
        fetched.push(...await fetchHistoricalCandles({
          ...range, coin, interval: options.interval, client: checked,
        }));
      }
      let rows = dedupeAndSortCandles([...old, ...fetched]);
      if (options.closedOnly) rows = rows.filter((row) => row.T < options.endTime);
      Object.assign(result, compareRows(old, rows, (r) => r.t));
      result.missing = detectCandleGaps(rows, options.interval).missing;
      next = { ...meta, kind: 'candles', interval: options.interval, rows };
    } else {
      const old = existing?.kind === 'funding' ? existing.rows : [];
      const fetched: FundingHistory[] = [];
      const checked: FundingSource = {
        async getFundingHistory(params) {
          const rows = await client.getFundingHistory(params);
          for (const row of rows) {
            if (!isFunding(row) || row.coin !== coin) {
              throw new Error('Unexpected funding row returned for ' + coin + '.');
            }
          }
          return rows;
        },
      };
      for (const range of ranges) {
        fetched.push(...await fetchHistoricalFunding({ ...range, coin, client: checked }));
      }
      const rows = dedupeAndSortFunding([...old, ...fetched]);
      Object.assign(result, compareRows(old, rows, (r) => r.time));
      result.missing = detectFundingGaps(rows).missing;
      next = { ...meta, kind: 'funding', rows };
    }

    const times = rowTimes(next);
    result.previousRows = existing?.rows.length ?? 0;
    result.totalRows = times.length;
    result.firstTime = times.length ? new Date(times[0]!).toISOString() : null;
    result.lastTime = times.length ? new Date(times[times.length - 1]!).toISOString() : null;

    if (options.write) {
      // An empty initial response should not prevent the next run from using its own initial range.
      if (next.rows.length > 0 || existing) {
        writeFileAtomic(file, JSON.stringify(next) + '\n');
        result.written = true;
        if (csvFile) writeFileAtomic(csvFile, archiveToCsv(next));
      }
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  } finally {
    if (locked) unlinkSync(lock);
  }
  return result;
}

/** Creates or incrementally extends persistent candle or funding archives. */
export async function syncArchives(options: SyncOptions): Promise<SyncResult> {
  if (!isTime(options.startTime) || !isTime(options.endTime) || options.startTime >= options.endTime) {
    throw new Error('Sync requires a start time earlier than its end time.');
  }
  if (options.kind === 'funding' && options.closedOnly) {
    throw new Error('--closed-only applies only to candle archives.');
  }
  const coins = [...new Set(options.coins.map(normaliseCoin))];
  if (coins.length === 0) throw new Error('Provide at least one coin to sync.');
  const client = options.client ?? createRestClient({ testnet: Boolean(options.testnet) });
  const results: SyncCoinResult[] = [];
  for (const coin of coins) results.push(await syncCoin(coin, options, client));
  return {
    network: options.testnet ? 'testnet' : 'mainnet',
    kind: options.kind,
    interval: options.kind === 'funding' ? '1h' : options.interval,
    mode: options.write ? 'live' : 'dry-run',
    coins: results,
  };
}

export function renderSyncTable(result: SyncResult): string {
  const table = [['Coin', 'Added', 'Updated', 'Removed', 'Total', 'Missing', 'File']];
  const errors: string[] = [];
  for (const c of result.coins) {
    if (c.error) errors.push(c.coin + ': Error: ' + c.error);
    else table.push([c.coin, String(c.added), String(c.updated), String(c.removed), String(c.totalRows), String(c.missing), c.file]);
  }
  const widths = table[0]!.map((_, i) => Math.max(...table.map((row) => row[i]!.length)));
  const lines = [
    'Hyperliquid ' + result.kind + ' sync (' + result.network + ', ' + result.mode + ')',
    ...table.map((row) => row.map((cell, i) => i === row.length - 1 ? cell : cell.padEnd(widths[i]! + 2)).join('')),
    ...errors,
  ];
  if (result.mode === 'dry-run') lines.push('Dry run: no files written. Pass --live to save the archives.');
  if (result.coins.some((c) => !c.error && c.missing > 0)) {
    lines.push('Missing intervals remain in some archives. Use --repair-gaps to request internal gaps again.');
  }
  return lines.join('\n') + '\n';
}
