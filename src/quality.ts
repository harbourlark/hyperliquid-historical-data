import type { Candle, FundingHistory } from '@siebly/hyperliquid-api';
import { INTERVAL_MS, type SupportedInterval } from './utils.js';

export const HOUR_MS = 3_600_000;

export interface GapRange {
  /** ISO time of the last row before the gap. */
  after: string;
  /** ISO time of the first row after the gap. */
  before: string;
  /** Number of consecutive missing intervals inside the gap. */
  missing: number;
}

export interface GapReport {
  /** Rows present after deduplication. */
  rows: number;
  /** Intervals expected between the first and last row, inclusive. */
  expected: number;
  /** Missing intervals between the first and last row. */
  missing: number;
  /** Number of separate gaps between the first and last row. */
  gapCount: number;
  /** Share of expected intervals that are present, 0 to 100. */
  coveragePct: number;
  /** Largest gaps first, capped at 10 entries. */
  gaps: GapRange[];
}

export interface WindowCoverage {
  /** Intervals expected across the requested time window. */
  expectedInWindow: number;
  /** Requested intervals before the first returned row (often older than the retained history). */
  missingBefore: number;
  /** Requested intervals after the last returned row. */
  missingAfter: number;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * Detects missing intervals in a list of timestamps. The bucket function maps a
 * raw timestamp to its interval index, so small timestamp offsets (funding rows
 * are stamped a few milliseconds after the hour) do not create false gaps.
 */
export function detectGaps(
  times: readonly number[],
  bucket: (time: number) => number,
  bucketToMs: (index: number) => number,
): GapReport {
  if (times.length === 0) {
    return { rows: 0, expected: 0, missing: 0, gapCount: 0, coveragePct: 0, gaps: [] };
  }
  const indexes = [...new Set(times.map(bucket))].sort((a, b) => a - b);
  const gaps: GapRange[] = [];
  let missing = 0;
  for (let i = 1; i < indexes.length; i += 1) {
    const prev = indexes[i - 1]!;
    const cur = indexes[i]!;
    const gap = cur - prev - 1;
    if (gap > 0) {
      missing += gap;
      gaps.push({ after: iso(bucketToMs(prev)), before: iso(bucketToMs(cur)), missing: gap });
    }
  }
  const expected = indexes[indexes.length - 1]! - indexes[0]! + 1;
  const coveragePct = expected > 0 ? ((expected - missing) / expected) * 100 : 0;
  return {
    rows: times.length,
    expected,
    missing,
    gapCount: gaps.length,
    coveragePct,
    gaps: gaps.sort((a, b) => b.missing - a.missing).slice(0, 10),
  };
}

function monthIndex(ms: number): number {
  const d = new Date(ms);
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
}

function monthIndexToMs(index: number): number {
  return Date.UTC(Math.floor(index / 12), index % 12, 1);
}

/** Interval index helpers. Monthly candles use calendar months; other intervals use fixed widths. */
export function intervalBucketing(interval: SupportedInterval): {
  bucket: (time: number) => number;
  bucketToMs: (index: number) => number;
} {
  if (interval === '1M') {
    return { bucket: monthIndex, bucketToMs: monthIndexToMs };
  }
  const step = INTERVAL_MS[interval];
  return {
    bucket: (time) => Math.floor(time / step),
    bucketToMs: (index) => index * step,
  };
}

/** Returns the open time of the interval that contains the given timestamp. */
export function intervalOpensAt(interval: SupportedInterval): (time: number) => number {
  const { bucket, bucketToMs } = intervalBucketing(interval);
  return (time) => bucketToMs(bucket(time));
}

export function detectCandleGaps(candles: readonly Candle[], interval: SupportedInterval): GapReport {
  const { bucket, bucketToMs } = intervalBucketing(interval);
  return detectGaps(
    candles.map((c) => c.t),
    bucket,
    bucketToMs,
  );
}

const fundingBucket = (time: number): number => Math.floor((time + HOUR_MS / 2) / HOUR_MS);

export function detectFundingGaps(rows: readonly FundingHistory[]): GapReport {
  return detectGaps(
    rows.map((r) => r.time),
    fundingBucket,
    (index) => index * HOUR_MS,
  );
}

/** Compares returned rows with the requested window to show history that starts late or ends early. */
export function windowCoverage(
  times: readonly number[],
  startTime: number,
  endTime: number,
  bucket: (time: number) => number,
  intervalOpensAt?: (time: number) => number,
): WindowCoverage {
  const firstIdx = bucket(startTime);
  const lastIdx = bucket(Math.max(startTime, endTime - 1));
  // When startTime falls inside an interval, that interval opened before startTime and is
  // outside the requested range, so it is not counted as missing.
  const startsMidInterval = intervalOpensAt ? intervalOpensAt(startTime) < startTime : false;
  const firstExpectedIdx = startsMidInterval ? firstIdx + 1 : firstIdx;
  const expectedInWindow = Math.max(0, lastIdx - firstExpectedIdx + 1);
  if (times.length === 0) {
    return { expectedInWindow, missingBefore: expectedInWindow, missingAfter: 0 };
  }
  const present = times.map(bucket);
  const minIdx = Math.min(...present);
  const maxIdx = Math.max(...present);
  return {
    expectedInWindow,
    missingBefore: Math.max(0, minIdx - firstExpectedIdx),
    missingAfter: Math.max(0, lastIdx - maxIdx),
  };
}

export function candleWindowCoverage(
  candles: readonly Candle[],
  interval: SupportedInterval,
  startTime: number,
  endTime: number,
): WindowCoverage {
  return windowCoverage(
    candles.map((c) => c.t),
    startTime,
    endTime,
    intervalBucketing(interval).bucket,
    intervalOpensAt(interval),
  );
}

export function fundingWindowCoverage(
  rows: readonly FundingHistory[],
  startTime: number,
  endTime: number,
): WindowCoverage {
  return windowCoverage(
    rows.map((r) => r.time),
    startTime,
    endTime,
    fundingBucket,
    (time) => Math.floor(time / HOUR_MS) * HOUR_MS,
  );
}

/** One-line quality summary for terminal output. */
export function formatGapLine(report: GapReport, coverage: WindowCoverage): string {
  const plural = (n: number, word: string): string => n + ' ' + word + (n === 1 ? '' : 's');
  const parts = [
    'Quality: ' + plural(report.missing, 'missing interval') + ' in ' + plural(report.gapCount, 'gap'),
    'coverage ' + report.coveragePct.toFixed(2) + '%',
  ];
  if (coverage.missingBefore > 0) {
    parts.push(plural(coverage.missingBefore, 'requested interval') + ' before the first row');
  }
  if (coverage.missingAfter > 0) {
    parts.push(plural(coverage.missingAfter, 'requested interval') + ' after the last row');
  }
  return parts.join('  |  ');
}
