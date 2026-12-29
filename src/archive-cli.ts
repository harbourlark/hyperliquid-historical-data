import { existsSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Candle, FundingHistory } from '@siebly/hyperliquid-api';
import { readArchive, renderSyncTable, syncArchives, writeFileAtomic, type ArchiveKind } from './archive.js';
import { resampleCandles } from './resample.js';
import {
  candlesToCsv, fundingToCsv, isSupportedInterval, parseCoinList, parseTimestampMs,
  resolveTimeRange, toJsonl, type SupportedInterval,
} from './utils.js';

type Flags = Map<string, string | boolean>;

function validate(flags: Flags, values: readonly string[], booleans: readonly string[]): void {
  for (const [key, value] of flags) {
    if (values.includes(key)) {
      if (typeof value !== 'string' || value.trim() === '') throw new Error('Flag --' + key + ' requires a value.');
    } else if (booleans.includes(key)) {
      if (value !== true && value !== 'true' && value !== 'false' && value !== '1' && value !== '0') {
        throw new Error('Flag --' + key + ' expects true or false.');
      }
    } else {
      throw new Error('Unknown flag --' + key + ' for this command. Run with --help to see available flags.');
    }
  }
}

function str(flags: Flags, key: string, fallback?: string): string | undefined {
  const value = flags.get(key);
  return typeof value === 'string' ? value : fallback;
}

function bool(flags: Flags, key: string): boolean {
  const value = flags.get(key);
  return value === true || value === 'true' || value === '1';
}

function interval(flags: Flags, key: string, fallback: SupportedInterval): SupportedInterval {
  const value = str(flags, key, fallback)!;
  if (!isSupportedInterval(value)) throw new Error('Unsupported --' + key + ' "' + value + '".');
  return value;
}

export async function runSyncCli(flags: Flags): Promise<void> {
  validate(flags,
    ['coin', 'coins', 'kind', 'interval', 'out-dir', 'from', 'days', 'hours', 'format'],
    ['live', 'testnet', 'json', 'csv', 'closed-only', 'repair-gaps']);
  if (flags.has('coin') && flags.has('coins')) throw new Error('Use either --coin or --coins, not both.');
  const kind = str(flags, 'kind', 'candles')!.toLowerCase();
  if (kind !== 'candles' && kind !== 'funding') throw new Error('Unsupported --kind "' + kind + '". Choose candles or funding.');
  if (flags.has('format') && str(flags, 'format') !== 'table' && str(flags, 'format') !== 'json') {
    throw new Error('sync prints a table or JSON summary. Use --csv to also save CSV copies, or use the export command.');
  }

  const specified = ['from', 'days', 'hours'].filter((key) => flags.has(key));
  if (specified.length > 1) throw new Error('Use only one of --from, --days or --hours with sync.');
  const endTime = Date.now();
  let startTime = endTime - 7 * 86_400_000;
  if (specified.length) {
    const range: Parameters<typeof resolveTimeRange>[0] = { nowMs: endTime };
    const key = specified[0]!;
    if (key === 'from') range.from = str(flags, 'from')!;
    else {
      const value = Number(str(flags, key));
      if (!Number.isFinite(value) || value <= 0) throw new Error('Flag --' + key + ' expects a positive number.');
      if (key === 'days') range.days = value;
      else range.hours = value;
    }
    startTime = resolveTimeRange(range).startTime;
  }

  const archiveKind: ArchiveKind = kind;
  const result = await syncArchives({
    coins: parseCoinList(str(flags, 'coins', str(flags, 'coin', 'BTC'))!),
    kind: archiveKind,
    interval: interval(flags, 'interval', '1h'),
    startTime,
    endTime,
    backfill: specified.length > 0,
    testnet: bool(flags, 'testnet') || process.env.HL_TESTNET === 'true',
    outDir: str(flags, 'out-dir', './data/archives')!,
    write: bool(flags, 'live'),
    closedOnly: bool(flags, 'closed-only'),
    repairGaps: bool(flags, 'repair-gaps'),
    csv: bool(flags, 'csv'),
  });
  if (bool(flags, 'json') || str(flags, 'format') === 'json') console.log(JSON.stringify(result, null, 2));
  else process.stdout.write(renderSyncTable(result));
  if (result.coins.some((c) => c.error)) process.exitCode = 1;
}

export function runExportCli(flags: Flags): void {
  validate(flags, ['file', 'format', 'out', 'from', 'to', 'resample'], ['json', 'include-incomplete']);
  const file = str(flags, 'file');
  if (!file) throw new Error('export requires --file <archive.json>.');
  const archive = readArchive(file);
  const format = bool(flags, 'json') ? 'json' : str(flags, 'format', 'csv')!.toLowerCase();
  if (format !== 'csv' && format !== 'json' && format !== 'jsonl') {
    throw new Error('Unsupported export format "' + format + '". Choose csv, json or jsonl.');
  }
  const from = flags.has('from') ? parseTimestampMs(str(flags, 'from')!) : -Infinity;
  const to = flags.has('to') ? parseTimestampMs(str(flags, 'to')!) : Infinity;
  if (from > to) throw new Error('--from must not be later than --to.');

  let rows: Candle[] | FundingHistory[];
  let omitted = 0;
  if (archive.kind === 'candles') {
    let candles = archive.rows.filter((c) => c.t >= from && c.t <= to);
    if (flags.has('resample')) {
      const resampled = resampleCandles(candles, archive.interval, interval(flags, 'resample', archive.interval), {
        includeIncomplete: bool(flags, 'include-incomplete'),
      });
      candles = resampled.candles;
      if (!bool(flags, 'include-incomplete')) {
        // A stored candle may still have been open when the archive was last synchronised.
        const snapshot = Date.parse(archive.updatedAt);
        const final = candles[candles.length - 1];
        if (final && archive.rows.some((c) => c.t >= final.t && c.t <= final.T && c.T >= snapshot)) {
          candles = candles.slice(0, -1);
          omitted += 1;
        }
      }
      omitted += resampled.omitted;
    } else if (bool(flags, 'include-incomplete')) {
      throw new Error('--include-incomplete requires --resample.');
    }
    rows = candles;
  } else {
    if (flags.has('resample') || flags.has('include-incomplete')) {
      throw new Error('--resample applies only to candle archives.');
    }
    rows = archive.rows.filter((r) => r.time >= from && r.time <= to);
  }

  let output: string;
  if (format === 'json') output = JSON.stringify(rows, null, 2) + '\n';
  else if (format === 'jsonl') output = toJsonl<Candle | FundingHistory>(rows);
  else {
    const candles: Candle[] = [];
    const funding: FundingHistory[] = [];
    for (const row of rows) {
      if ('t' in row) candles.push(row);
      else funding.push(row);
    }
    output = archive.kind === 'candles' ? candlesToCsv(candles) : fundingToCsv(funding);
  }

  const out = str(flags, 'out');
  if (out) {
    let same = resolve(out) === resolve(file);
    if (existsSync(out)) {
      same ||= realpathSync(out) === realpathSync(file);
      const a = statSync(out);
      const b = statSync(file);
      same ||= a.dev === b.dev && a.ino === b.ino;
    }
    if (same) throw new Error('Export output must not overwrite the source archive.');
    writeFileAtomic(out, output);
    console.error('Exported ' + rows.length + ' rows to ' + out + '.');
  } else {
    process.stdout.write(output);
  }
  if (omitted > 0) {
    console.error('Omitted ' + omitted + ' incomplete resampled ' + (omitted === 1 ? 'period' : 'periods') + '. Use --include-incomplete to keep them.');
  }
}

export const ARCHIVE_HELP = [
  'Sync and export flags:',
  '  sync --coins <list>    Create or incrementally update persistent candle or funding archives',
  '                         --kind candles|funding, --interval, --out-dir (default: ./data/archives)',
  '                         --from, --days or --hours sets the initial range or backfills earlier data',
  '                         --closed-only stores finished candles; --repair-gaps retries internal gaps',
  '                         --csv also writes CSV copies; --live saves files (dry run by default)',
  '  export --file <path>   Export an archive offline as csv (default), json or jsonl via --format',
  '                         --from and --to filter rows; --resample <interval> aggregates candles',
  '                         --include-incomplete keeps partial resampled periods; --out writes a file',
  '',
].join('\n');
