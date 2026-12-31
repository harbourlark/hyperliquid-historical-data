import type { Candle, FundingHistory } from '@siebly/hyperliquid-api';
import type { HistoricalArchive } from './archive.js';
import { HOUR_MS, intervalBucketing } from './quality.js';
import { resampleCandles } from './resample.js';
import {
  csvEscape, dedupeAndSortCandles, type SupportedInterval,
} from './utils.js';

export interface FundingJoinOptions {
  from?: number | undefined;
  to?: number | undefined;
  resample?: SupportedInterval | undefined;
  includeOpen?: boolean | undefined;
  /** Keep only candles for which every expected hourly funding record is available. */
  requireComplete?: boolean | undefined;
}

export interface FundingJoinRow {
  open_time_ms: number;
  open_time_iso: string;
  close_time_ms: number;
  coin: string;
  interval: SupportedInterval;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
  trades: number;
  funding_count: number;
  expected_funding_count: number;
  missing_funding_count: number;
  funding_rate_sum: number | null;
  average_funding_rate: number | null;
  last_funding_time_ms: number | null;
  last_funding_rate: number | null;
  last_premium: number | null;
  cumulative_funding_rate: number;
  funding_complete: boolean;
}

export interface FundingJoinResult {
  network: 'mainnet' | 'testnet';
  coin: string;
  interval: SupportedInterval;
  excludedOpenCandles: number;
  omittedIncompletePeriods: number;
  omittedMissingFunding: number;
  rows: FundingJoinRow[];
}

const clean = (value: number): number => Number(value.toPrecision(15));
const fundingHour = (time: number): number => Math.floor((time + HOUR_MS / 2) / HOUR_MS) * HOUR_MS;

/** Combines saved candles and hourly funding without making network requests. */
export function joinCandlesWithFunding(
  candles: HistoricalArchive,
  funding: HistoricalArchive,
  options: FundingJoinOptions = {},
): FundingJoinResult {
  if (candles.kind !== 'candles') throw new Error('The first archive must contain candles.');
  if (funding.kind !== 'funding') throw new Error('The second archive must contain funding history.');
  if (candles.network !== funding.network) throw new Error('Candle and funding archives must use the same network.');
  if (candles.coin !== funding.coin) throw new Error('Candle and funding archives must be for the same coin.');

  const from = options.from ?? -Infinity;
  const to = options.to ?? Infinity;
  if (Number.isNaN(from) || Number.isNaN(to) || from > to) {
    throw new Error('Invalid time range: --from must not be later than --to.');
  }
  const snapshot = Date.parse(candles.updatedAt);
  if (!Number.isFinite(snapshot)) {
    throw new Error('Archive for ' + candles.coin + ' has an invalid updatedAt timestamp.');
  }

  const source: Candle[] = [];
  let excludedOpenCandles = 0;
  const interval = options.resample ?? candles.interval;
  for (const candle of dedupeAndSortCandles(candles.rows)) {
    if (candle.s !== candles.coin || candle.i !== candles.interval) {
      throw new Error('Funding joins require candles from a single market and interval.');
    }
    if (!options.includeOpen && candle.T >= snapshot) {
      const start = interval === candles.interval
        ? candle.t
        : (() => {
          const b = intervalBucketing(interval);
          return b.bucketToMs(b.bucket(candle.t));
        })();
      if (start >= from && start <= to) excludedOpenCandles++;
      continue;
    }
    source.push(candle);
  }

  let selected = source;
  let omittedIncompletePeriods = 0;
  if (options.resample !== undefined) {
    const all = resampleCandles(source, candles.interval, interval, { includeIncomplete: true });
    if (options.includeOpen) {
      const complete = new Set(resampleCandles(source, candles.interval, interval).candles.map((c) => c.t));
      const b = intervalBucketing(interval);
      const openPeriods = new Set(source.filter((c) => c.T >= snapshot).map((c) => b.bucketToMs(b.bucket(c.t))));
      selected = all.candles.filter((c) => complete.has(c.t) || openPeriods.has(c.t));
    } else {
      selected = resampleCandles(source, candles.interval, interval).candles;
    }
    omittedIncompletePeriods = all.candles.filter(
      (c) => c.t >= from && c.t <= to,
    ).length - selected.filter((c) => c.t >= from && c.t <= to).length;
  }

  const unique = new Map<number, FundingHistory>();
  for (const row of [...funding.rows].sort((a, b) => a.time - b.time)) {
    if (row.coin !== funding.coin || !Number.isSafeInteger(row.time)
      || row.fundingRate.trim() === '' || row.premium.trim() === ''
      || !Number.isFinite(Number(row.fundingRate)) || !Number.isFinite(Number(row.premium))) {
      throw new Error('Invalid funding record for ' + funding.coin + '.');
    }
    unique.set(fundingHour(row.time), row);
  }
  const hours = [...unique.keys()].sort((a, b) => a - b);
  const chronological = [...unique.values()].sort((a, b) => a.time - b.time);

  const lowerBound = (values: readonly number[], target: number): number => {
    let low = 0;
    let high = values.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (values[mid]! < target) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  const actualTimes = chronological.map((r) => r.time);

  const rows: FundingJoinRow[] = [];
  let cumulative = 0;
  let omittedMissingFunding = 0;
  for (const candle of selected) {
    if (candle.t < from || candle.t > to) continue;
    const firstHour = Math.ceil(candle.t / HOUR_MS);
    const lastHour = Math.floor(candle.T / HOUR_MS);
    const expected = Math.max(0, lastHour - firstHour + 1);
    const begin = lowerBound(hours, candle.t);
    const end = lowerBound(hours, candle.T + 1);
    const records = hours.slice(begin, end).map((h) => unique.get(h)!);
    const missing = Math.max(0, expected - records.length);
    if (options.requireComplete && missing > 0) {
      omittedMissingFunding++;
      continue;
    }
    const sum = clean(records.reduce((total, row) => total + Number(row.fundingRate), 0));
    const rate = records.length === 0 && expected > 0 ? null : sum;
    cumulative = clean(cumulative + (rate ?? 0));
    const lastIndex = lowerBound(actualTimes, candle.T + 1) - 1;
    const last = lastIndex >= 0 ? chronological[lastIndex]! : undefined;
    rows.push({
      open_time_ms: candle.t,
      open_time_iso: new Date(candle.t).toISOString(),
      close_time_ms: candle.T,
      coin: candle.s,
      interval,
      open: candle.o,
      high: candle.h,
      low: candle.l,
      close: candle.c,
      volume: candle.v,
      trades: candle.n,
      funding_count: records.length,
      expected_funding_count: expected,
      missing_funding_count: missing,
      funding_rate_sum: rate,
      average_funding_rate: records.length > 0 ? clean(sum / records.length) : null,
      last_funding_time_ms: last?.time ?? null,
      last_funding_rate: last ? Number(last.fundingRate) : null,
      last_premium: last ? Number(last.premium) : null,
      cumulative_funding_rate: cumulative,
      funding_complete: missing === 0,
    });
  }
  return {
    network: candles.network,
    coin: candles.coin,
    interval,
    excludedOpenCandles,
    omittedIncompletePeriods,
    omittedMissingFunding,
    rows,
  };
}

export function joinedFundingToCsv(rows: readonly FundingJoinRow[]): string {
  const header: (keyof FundingJoinRow)[] = [
    'open_time_ms', 'open_time_iso', 'close_time_ms', 'coin', 'interval',
    'open', 'high', 'low', 'close', 'volume', 'trades',
    'funding_count', 'expected_funding_count', 'missing_funding_count',
    'funding_rate_sum', 'average_funding_rate', 'last_funding_time_ms',
    'last_funding_rate', 'last_premium', 'cumulative_funding_rate', 'funding_complete',
  ];
  return [header.join(','), ...rows.map((row) => header.map((key) => csvEscape(row[key])).join(','))].join('\n') + '\n';
}
