import type { Candle } from '@siebly/hyperliquid-api';
import type { CandleArchive, HistoricalArchive } from './archive.js';
import { resampleCandles } from './resample.js';
import { csvEscape, dedupeAndSortCandles, type SupportedInterval } from './utils.js';

export interface AlignOptions {
  /** Inner keeps timestamps present in every archive. Outer keeps every timestamp. */
  join?: 'inner' | 'outer';
  field?: 'close' | 'open' | 'high' | 'low' | 'volume';
  resample?: SupportedInterval;
  from?: number;
  to?: number;
  includeOpen?: boolean;
}

export interface AlignedRow {
  openTime: number;
  openTimeIso: string;
  values: Record<string, string | null>;
}

export interface AlignResult {
  network: 'mainnet' | 'testnet';
  interval: SupportedInterval;
  field: NonNullable<AlignOptions['field']>;
  columns: string[];
  rows: AlignedRow[];
}

const FIELDS = { close: 'c', open: 'o', high: 'h', low: 'l', volume: 'v' } as const;

/** Aligns saved candle archives by opening time. Missing values are never filled. */
export function alignCandleArchives(
  archives: readonly HistoricalArchive[],
  options: AlignOptions = {},
): AlignResult {
  if (archives.length < 2) throw new Error('align requires at least two candle archives.');
  const candles: CandleArchive[] = archives.map((archive) => {
    if (archive.kind !== 'candles') {
      throw new Error('align accepts only candle archives; ' + archive.coin + ' is a funding archive.');
    }
    return archive;
  });
  const first = candles[0]!;
  const interval = options.resample ?? first.interval;
  const field = options.field ?? 'close';
  const from = options.from ?? -Infinity;
  const to = options.to ?? Infinity;
  if (from > to) throw new Error('--from must not be later than --to.');

  const seen = new Set<string>();
  const series = candles.map((archive) => {
    if (archive.network !== first.network) {
      throw new Error('Cannot align Mainnet and Testnet archives.');
    }
    if (seen.has(archive.coin)) throw new Error('Duplicate market: ' + archive.coin + '.');
    seen.add(archive.coin);
    if (!options.resample && archive.interval !== interval) {
      throw new Error('Archives have different intervals. Use --resample to select a common interval.');
    }

    const snapshot = Date.parse(archive.updatedAt);
    if (!Number.isFinite(snapshot)) {
      throw new Error('Archive for ' + archive.coin + ' has an invalid updatedAt timestamp.');
    }
    let rows: Candle[] = dedupeAndSortCandles(archive.rows);
    if (!options.includeOpen) rows = rows.filter((c) => c.T < snapshot);
    if (archive.interval !== interval) {
      rows = resampleCandles(rows, archive.interval, interval).candles;
    }
    const values = new Map<number, string>();
    for (const row of rows) {
      if (row.t >= from && row.t <= to) values.set(row.t, row[FIELDS[field]]);
    }
    return values;
  });

  const times = [...new Set(series.flatMap((values) => [...values.keys()]))].sort((a, b) => a - b);
  const columns = candles.map((archive) => archive.coin);
  const rows: AlignedRow[] = [];
  for (const time of times) {
    const complete = series.every((values) => values.has(time));
    if ((options.join ?? 'inner') === 'inner' && !complete) continue;
    rows.push({
      openTime: time,
      openTimeIso: new Date(time).toISOString(),
      values: Object.fromEntries(columns.map((column, i) => [column, series[i]!.get(time) ?? null])),
    });
  }
  return { network: first.network, interval, field, columns, rows };
}

export function alignedToCsv(result: AlignResult): string {
  const lines = [
    ['open_time_ms', 'open_time_iso', ...result.columns].map(csvEscape).join(','),
    ...result.rows.map((row) =>
      [row.openTime, row.openTimeIso, ...result.columns.map((column) => row.values[column] ?? null)]
        .map(csvEscape)
        .join(','),
    ),
  ];
  return lines.join('\n') + '\n';
}
