/**
 * Multi-coin batch downloads for candles and funding history.
 *
 * Kept separate from cli.ts so the planning, formatting, and summary logic can
 * be checked by unit tests without network access.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Candle, FundingHistory } from '@siebly/hyperliquid-api';
import { fetchHistoricalCandles, fetchHistoricalFunding } from './fetchers.js';
import {
  candleWindowCoverage,
  detectCandleGaps,
  detectFundingGaps,
  fundingWindowCoverage,
  type GapReport,
  type WindowCoverage,
} from './quality.js';
import {
  candlesToCsv,
  csvEscape,
  fundingToCsv,
  safeCoinFileName,
  summariseCandles,
  summariseFunding,
  toJsonl,
  type SupportedInterval,
} from './utils.js';

export type BatchKind = 'candles' | 'funding';
export type BatchFileFormat = 'csv' | 'json' | 'jsonl';

export interface BatchOptions {
  kind: BatchKind;
  coins: string[];
  interval: SupportedInterval;
  startTime: number;
  endTime: number;
  testnet: boolean;
  format: BatchFileFormat;
  outDir: string;
  /** When false, files are planned and summarised but not written. */
  write: boolean;
  combined: boolean;
}

export interface BatchCoinResult {
  coin: string;
  rows: number;
  firstTime: string | null;
  lastTime: string | null;
  missing: number;
  gapCount: number;
  coveragePct: number;
  missingBefore: number;
  missingAfter: number;
  changePct: number | null;
  meanAnnualisedAprPct: number | null;
  minAnnualisedAprPct: number | null;
  maxAnnualisedAprPct: number | null;
  file: string;
  written: boolean;
  error?: string;
}

export interface BatchResult {
  network: 'mainnet' | 'testnet';
  kind: BatchKind;
  interval: SupportedInterval | '1h';
  format: BatchFileFormat;
  mode: 'live' | 'dry-run';
  startTime: string;
  endTime: string;
  coins: BatchCoinResult[];
  combinedFile: string | null;
  totalRows: number;
}

export function batchFileName(kind: BatchKind, coin: string, interval: SupportedInterval, format: BatchFileFormat): string {
  const safe = safeCoinFileName(coin);
  return kind === 'candles' ? safe + '_candles_' + interval + '.' + format : safe + '_funding.' + format;
}

export function combinedFileName(kind: BatchKind, interval: SupportedInterval, format: BatchFileFormat): string {
  return kind === 'candles' ? 'all_candles_' + interval + '.' + format : 'all_funding.' + format;
}

/** Serialises rows as CSV, JSON, or JSONL. */
export function serialiseRows<T>(rows: readonly T[], format: BatchFileFormat, toCsv: (rows: readonly T[]) => string): string {
  if (format === 'csv') return toCsv(rows);
  if (format === 'jsonl') return toJsonl(rows);
  return JSON.stringify(rows, null, 2) + '\n';
}

/** Combined CSV keeps the header once and stacks every coin underneath. */
export function combineCsv(parts: readonly string[]): string {
  const nonEmpty = parts.filter((p) => p.length > 0);
  if (nonEmpty.length === 0) return '';
  const header = nonEmpty[0]!.split('\n')[0]!;
  const body = nonEmpty.flatMap((p) => p.split('\n').slice(1).filter((line) => line.length > 0));
  return [header, ...body].join('\n') + '\n';
}

export function combineJsonl(parts: readonly (readonly unknown[])[]): string {
  return toJsonl(parts.flat());
}

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

function round(n: number, dp: number): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}

function qualityFields(report: GapReport, coverage: WindowCoverage) {
  return {
    missing: report.missing,
    gapCount: report.gapCount,
    coveragePct: round(report.coveragePct, 2),
    missingBefore: coverage.missingBefore,
    missingAfter: coverage.missingAfter,
  };
}

export async function runBatchDownload(options: BatchOptions): Promise<BatchResult> {
  const results: BatchCoinResult[] = [];
  const candleParts: Candle[][] = [];
  const fundingParts: FundingHistory[][] = [];
  const csvParts: string[] = [];
  let totalRows = 0;

  for (const coin of options.coins) {
    const file = join(options.outDir, batchFileName(options.kind, coin, options.interval, options.format));
    try {
      if (options.kind === 'candles') {
        const candles = await fetchHistoricalCandles({
          coin,
          interval: options.interval,
          startTime: options.startTime,
          endTime: options.endTime,
          testnet: options.testnet,
        });
        const summary = summariseCandles(candles);
        const quality = qualityFields(
          detectCandleGaps(candles, options.interval),
          candleWindowCoverage(candles, options.interval, options.startTime, options.endTime),
        );
        if (options.write) {
          writeFile(file, serialiseRows(candles, options.format, candlesToCsv));
        }
        candleParts.push(candles);
        csvParts.push(candlesToCsv(candles));
        totalRows += candles.length;
        results.push({
          coin,
          rows: candles.length,
          firstTime: summary.firstTime,
          lastTime: summary.lastTime,
          ...quality,
          changePct: summary.changePct === null ? null : round(summary.changePct, 2),
          meanAnnualisedAprPct: null,
          minAnnualisedAprPct: null,
          maxAnnualisedAprPct: null,
          file,
          written: options.write,
        });
      } else {
        const rows = await fetchHistoricalFunding({
          coin,
          startTime: options.startTime,
          endTime: options.endTime,
          testnet: options.testnet,
        });
        const summary = summariseFunding(rows);
        const quality = qualityFields(
          detectFundingGaps(rows),
          fundingWindowCoverage(rows, options.startTime, options.endTime),
        );
        if (options.write) {
          writeFile(file, serialiseRows(rows, options.format, fundingToCsv));
        }
        fundingParts.push(rows);
        csvParts.push(fundingToCsv(rows));
        totalRows += rows.length;
        results.push({
          coin,
          rows: rows.length,
          firstTime: summary.firstTime,
          lastTime: summary.lastTime,
          ...quality,
          changePct: null,
          meanAnnualisedAprPct: rows.length ? round(summary.annualisedAprPct, 2) : null,
          minAnnualisedAprPct: rows.length ? round(summary.minAnnualisedAprPct, 2) : null,
          maxAnnualisedAprPct: rows.length ? round(summary.maxAnnualisedAprPct, 2) : null,
          file,
          written: options.write,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      results.push({
        coin,
        rows: 0,
        firstTime: null,
        lastTime: null,
        missing: 0,
        gapCount: 0,
        coveragePct: 0,
        missingBefore: 0,
        missingAfter: 0,
        changePct: null,
        meanAnnualisedAprPct: null,
        maxAnnualisedAprPct: null,
        minAnnualisedAprPct: null,
        file,
        written: false,
        error: message,
      });
    }
  }

  let combinedFile: string | null = null;
  if (options.combined) {
    combinedFile = join(options.outDir, combinedFileName(options.kind, options.interval, options.format));
    if (options.write) {
      let content: string;
      if (options.format === 'csv') {
        content = combineCsv(csvParts);
      } else if (options.format === 'jsonl') {
        content = combineJsonl(options.kind === 'candles' ? candleParts : fundingParts);
      } else {
        const byCoin: Record<string, unknown> = {};
        options.coins.forEach((coin, i) => {
          byCoin[coin] = (options.kind === 'candles' ? candleParts[i] : fundingParts[i]) ?? [];
        });
        content = JSON.stringify(byCoin, null, 2) + '\n';
      }
      writeFile(combinedFile, content);
    }
  }

  return {
    network: options.testnet ? 'testnet' : 'mainnet',
    kind: options.kind,
    interval: options.kind === 'candles' ? options.interval : '1h',
    format: options.format,
    mode: options.write ? 'live' : 'dry-run',
    startTime: new Date(options.startTime).toISOString(),
    endTime: new Date(options.endTime).toISOString(),
    coins: results,
    combinedFile,
    totalRows,
  };
}

const coinWidth = (result: BatchResult): number => Math.max(6, ...result.coins.map((c) => c.coin.length));

const short = (isoTime: string | null): string => (isoTime ? isoTime.replace('T', ' ').slice(0, 16) : 'n/a');
const pct = (n: number | null, dp = 2): string => (n === null ? 'n/a' : n.toFixed(dp) + '%');

/** Renders the per-coin summary table for terminal output. */
export function renderBatchTable(result: BatchResult): string {
  const lines: string[] = [];
  const label = result.kind === 'candles' ? 'candles ' + result.interval : 'hourly funding';
  const modeLabel = result.mode === 'live' ? 'LIVE (files written)' : 'DRY-RUN (pass --live to write files)';
  lines.push('Hyperliquid batch ' + label + ' download (' + result.network + ', ' + modeLabel + ')');
  lines.push('Window: ' + result.startTime + ' to ' + result.endTime + '  |  Format: ' + result.format);
  lines.push('');
  const metric = result.kind === 'candles' ? 'Change' : 'Mean APR';
  const header =
    'Coin    ' + 'Rows'.padStart(6) + '  ' + 'First (UTC)'.padEnd(16) + '  ' + 'Last (UTC)'.padEnd(16) + '  ' +
    'Missing'.padStart(7) + '  ' + 'Gaps'.padStart(4) + '  ' + 'Coverage'.padStart(8) + '  ' + metric.padStart(8) + '  File';
  const width = coinWidth(result);
  lines.push(' '.repeat(width - 6) + header);
  lines.push('-'.repeat(header.length + width - 6));
  for (const c of result.coins) {
    const m = result.kind === 'candles' ? pct(c.changePct) : pct(c.meanAnnualisedAprPct);
    lines.push(
      c.coin.padEnd(width) + '  ' + String(c.rows).padStart(6) + '  ' + short(c.firstTime).padEnd(16) + '  ' + short(c.lastTime).padEnd(16) + '  ' +
        String(c.missing).padStart(7) + '  ' + String(c.gapCount).padStart(4) + '  ' + (c.rows ? c.coveragePct.toFixed(2) + '%' : 'n/a').padStart(8) + '  ' +
        m.padStart(8) + '  ' + c.file + (c.error ? '  (error: ' + c.error + ')' : ''),
    );
  }
  lines.push('');
  const late = result.coins.filter((c) => c.missingBefore > 0).map((c) => c.coin + ' (' + c.missingBefore + ')');
  lines.push('Total rows: ' + result.totalRows + ' across ' + result.coins.length + ' coin' + (result.coins.length === 1 ? '' : 's'));
  if (late.length > 0) {
    lines.push('Requested intervals before the first row, usually older than the retained candle history: ' + late.join(', '));
  }
  if (result.combinedFile) {
    lines.push('Combined file: ' + result.combinedFile);
  }
  return lines.join('\n') + '\n';
}

/** CSV summary of a batch run, one row per coin. */
export function batchSummaryToCsv(result: BatchResult): string {
  const header = 'coin,kind,rows,first_time,last_time,missing_intervals,gaps,coverage_pct,missing_before,missing_after,change_pct,mean_apr_pct,min_apr_pct,max_apr_pct,file';
  const rows = result.coins.map((c) =>
    [
      c.coin,
      result.kind,
      c.rows,
      c.firstTime ?? '',
      c.lastTime ?? '',
      c.missing,
      c.gapCount,
      c.coveragePct,
      c.missingBefore,
      c.missingAfter,
      c.changePct ?? '',
      c.meanAnnualisedAprPct ?? '',
      c.minAnnualisedAprPct ?? '',
      c.maxAnnualisedAprPct ?? '',
      c.file,
    ]
      .map(csvEscape)
      .join(','),
  );
  return [header, ...rows].join('\n') + '\n';
}
