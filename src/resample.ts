import type { Candle } from '@siebly/hyperliquid-api';
import { intervalBucketing } from './quality.js';
import { INTERVAL_MS, dedupeAndSortCandles, type SupportedInterval } from './utils.js';

export interface ResampleResult {
  candles: Candle[];
  /** Number of target periods that lacked one or more source candles. */
  incomplete: number;
  /** Number of incomplete periods omitted from the output. */
  omitted: number;
}

function sumDecimals(values: readonly string[]): string {
  return String(Number(values.reduce((sum, value) => sum + Number(value), 0).toPrecision(15)));
}

/**
 * Aggregates candles from one market into larger UTC intervals without making API requests.
 * Incomplete periods are omitted unless includeIncomplete is set.
 */
export function resampleCandles(
  candles: readonly Candle[],
  source: SupportedInterval,
  target: SupportedInterval,
  options: { includeIncomplete?: boolean } = {},
): ResampleResult {
  const sourceMs = INTERVAL_MS[source];
  const targetMs = INTERVAL_MS[target];
  const compatible = target === '1M'
    ? source !== '1M' && INTERVAL_MS['1d'] % sourceMs === 0
    : source !== '1M' && targetMs > sourceMs && targetMs % sourceMs === 0;
  if (!compatible) {
    throw new Error('Cannot resample ' + source + ' candles to ' + target + '. Choose a larger interval that is an exact multiple of the source interval.');
  }

  const groups = new Map<number, Candle[]>();
  const { bucket, bucketToMs } = intervalBucketing(target);
  const first = candles[0];
  for (const candle of dedupeAndSortCandles(candles)) {
    if (candle.i !== source || candle.s !== first?.s) {
      throw new Error('Resampling requires candles from a single coin and source interval.');
    }
    const index = bucket(candle.t);
    const group = groups.get(index);
    if (group) group.push(candle);
    else groups.set(index, [candle]);
  }

  const result: ResampleResult = { candles: [], incomplete: 0, omitted: 0 };
  for (const [index, group] of groups) {
    const start = bucketToMs(index);
    const end = bucketToMs(index + 1);
    const expected = (end - start) / sourceMs;
    const aligned = group.every((c, i) => c.t === start + i * sourceMs);
    if (group.length !== expected || !aligned) {
      result.incomplete += 1;
      if (!options.includeIncomplete) {
        result.omitted += 1;
        continue;
      }
    }
    const open = group[0]!;
    const close = group[group.length - 1]!;
    result.candles.push({
      t: start,
      T: end - 1,
      s: open.s,
      i: target,
      o: open.o,
      h: group.reduce((best, c) => Number(c.h) > Number(best) ? c.h : best, open.h),
      l: group.reduce((best, c) => Number(c.l) < Number(best) ? c.l : best, open.l),
      c: close.c,
      v: sumDecimals(group.map((c) => c.v)),
      n: group.reduce((sum, c) => sum + c.n, 0),
    });
  }
  return result;
}
