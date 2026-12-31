import type { CandleArchive, HistoricalArchive } from './archive.js';
import { INTERVAL_MS, csvEscape, dedupeAndSortCandles, type SupportedInterval } from './utils.js';

export type SeasonalityGroup = 'hour' | 'weekday' | 'month';

export interface SeasonalityOptions {
  by?: SeasonalityGroup;
  from?: number;
  to?: number;
  includeOpen?: boolean;
}

export interface SeasonalityRow {
  period: number;
  label: string;
  candles: number;
  averageReturnPercent: number;
  medianReturnPercent: number;
  averageRangePercent: number;
  positiveCandlesPercent: number;
  totalVolume: number;
  averageVolume: number;
  totalTrades: number;
}

export interface SeasonalityResult {
  network: 'mainnet' | 'testnet';
  coin: string;
  interval: SupportedInterval;
  by: SeasonalityGroup;
  timeZone: 'UTC';
  candles: number;
  excludedOpenCandles: number;
  rows: SeasonalityRow[];
}

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Summarise saved candles by the UTC time at which each candle opened. */
export function analyseSeasonality(
  archive: HistoricalArchive,
  options: SeasonalityOptions = {},
): SeasonalityResult {
  if (archive.kind !== 'candles') {
    throw new Error('seasonality accepts only candle archives; ' + archive.coin + ' is a funding archive.');
  }
  return summarise(archive, options);
}

function summarise(archive: CandleArchive, options: SeasonalityOptions): SeasonalityResult {
  const by = options.by ?? 'hour';
  if (!['hour', 'weekday', 'month'].includes(by)) throw new Error('--by must be hour, weekday or month.');
  const interval = archive.interval;
  if (by === 'hour' && INTERVAL_MS[interval] > INTERVAL_MS['1h']) {
    throw new Error('Grouping by hour requires candles of one hour or less.');
  }
  if (by === 'weekday' && ['3d', '1w', '1M'].includes(interval)) {
    throw new Error('Grouping by weekday requires daily candles or shorter.');
  }
  if (by === 'month' && ['3d', '1w'].includes(interval)) {
    throw new Error('Grouping by month requires daily, shorter or monthly candles.');
  }
  const from = options.from ?? -Infinity;
  const to = options.to ?? Infinity;
  if (Number.isNaN(from) || Number.isNaN(to) || from > to) {
    throw new Error('Invalid time range: --from must not be later than --to.');
  }
  const snapshot = Date.parse(archive.updatedAt);
  if (!Number.isFinite(snapshot)) {
    throw new Error('Archive for ' + archive.coin + ' has an invalid updatedAt timestamp.');
  }

  const groups = new Map<number, {
    returns: number[]; ranges: number[]; volume: number; trades: number;
  }>();
  let candles = 0;
  let excludedOpenCandles = 0;
  for (const candle of dedupeAndSortCandles(archive.rows)) {
    if (candle.t < from || candle.t > to) continue;
    if (!options.includeOpen && candle.T >= snapshot) {
      excludedOpenCandles++;
      continue;
    }
    if (candle.s !== archive.coin || candle.i !== interval) {
      throw new Error('Seasonality requires candles from a single market and interval.');
    }
    const [open, high, low, close, volume] = [candle.o, candle.h, candle.l, candle.c, candle.v].map(Number) as [
      number, number, number, number, number,
    ];
    if (
      !Number.isFinite(candle.t) ||
      ![open, high, low, close].every((n) => Number.isFinite(n) && n > 0) ||
      !Number.isFinite(volume) || volume < 0 ||
      high < Math.max(open, low, close) || low > Math.min(open, close) ||
      !Number.isFinite(candle.n) || candle.n < 0
    ) {
      throw new Error('Invalid candle in archive for ' + archive.coin + '.');
    }
    const date = new Date(candle.t);
    const period = by === 'hour'
      ? date.getUTCHours()
      : by === 'weekday'
        ? (date.getUTCDay() + 6) % 7
        : date.getUTCMonth();
    let group = groups.get(period);
    if (!group) {
      group = { returns: [], ranges: [], volume: 0, trades: 0 };
      groups.set(period, group);
    }
    group.returns.push(((close - open) / open) * 100);
    group.ranges.push(((high - low) / open) * 100);
    group.volume += volume;
    group.trades += candle.n;
    candles++;
  }

  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
  const rows = [...groups.entries()].sort(([a], [b]) => a - b).map(([period, group]) => {
    const count = group.returns.length;
    return {
      period,
      label: by === 'hour'
        ? String(period).padStart(2, '0') + ':00'
        : by === 'weekday' ? WEEKDAYS[period]! : MONTHS[period]!,
      candles: count,
      averageReturnPercent: sum(group.returns) / count,
      medianReturnPercent: median(group.returns),
      averageRangePercent: sum(group.ranges) / count,
      positiveCandlesPercent: (group.returns.filter((r) => r > 0).length / count) * 100,
      totalVolume: group.volume,
      averageVolume: group.volume / count,
      totalTrades: group.trades,
    };
  });
  return {
    network: archive.network,
    coin: archive.coin,
    interval,
    by,
    timeZone: 'UTC',
    candles,
    excludedOpenCandles,
    rows,
  };
}

export function seasonalityToCsv(result: SeasonalityResult): string {
  const lines: (string | number)[][] = [[
    'market', 'network', 'interval', 'group', 'period', 'label', 'candles',
    'average_return_percent', 'median_return_percent', 'average_range_percent',
    'positive_candles_percent', 'total_volume', 'average_volume', 'total_trades',
  ]];
  for (const row of result.rows) {
    lines.push([
      result.coin, result.network, result.interval, result.by, row.period, row.label,
      row.candles, row.averageReturnPercent, row.medianReturnPercent, row.averageRangePercent,
      row.positiveCandlesPercent, row.totalVolume, row.averageVolume, row.totalTrades,
    ]);
  }
  return lines.map((line) => line.map(csvEscape).join(',')).join('\n') + '\n';
}
