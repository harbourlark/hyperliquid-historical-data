import test from 'node:test';
import assert from 'node:assert/strict';
import type { Candle, FundingHistory, UserFill } from '@siebly/hyperliquid-api';
import {
  candlesToCsv,
  csvEscape,
  dedupeAndSortCandles,
  dedupeAndSortFills,
  dedupeAndSortFunding,
  fundingToCsv,
  isSupportedInterval,
  isValidWalletAddress,
  normaliseCoin,
  parseTimestampMs,
  resolveTimeRange,
  summariseCandles,
  summariseFills,
  summariseFunding,
  toJsonl,
} from '../src/utils.js';
import { parseArgs } from '../src/cli.js';

test('parseTimestampMs handles ISO strings, epoch seconds, and epoch ms', () => {
  assert.equal(parseTimestampMs('2026-12-01T00:00:00Z'), 1796083200000);
  assert.equal(parseTimestampMs('1796083200'), 1796083200000);
  assert.equal(parseTimestampMs('1796083200000'), 1796083200000);
  assert.throws(() => parseTimestampMs('not-a-date'));
});

test('resolveTimeRange computes lookback from days or hours', () => {
  const nowMs = 1_796_083_200_000;
  const byDays = resolveTimeRange({ days: 2, nowMs });
  assert.equal(byDays.endTime, nowMs);
  assert.equal(byDays.startTime, nowMs - 2 * 86_400_000);

  const byHours = resolveTimeRange({ hours: 6, nowMs });
  assert.equal(byHours.startTime, nowMs - 6 * 3_600_000);

  assert.throws(() => resolveTimeRange({ from: '2026-12-05T00:00:00Z', to: '2026-12-01T00:00:00Z' }));
});

test('interval and coin validation helpers normalise inputs', () => {
  assert.equal(isSupportedInterval('1h'), true);
  assert.equal(isSupportedInterval('2m'), false);
  assert.equal(normaliseCoin(' btc '), 'BTC');
  assert.equal(normaliseCoin('@107'), '@107');
  assert.equal(isValidWalletAddress('0x7fdafde5cfb5465924316eced2d3715494c517d1'), true);
  assert.equal(isValidWalletAddress('0x1234'), false);
});

test('dedupeAndSortCandles and summariseCandles compute accurate stats', () => {
  const raw: Candle[] = [
    { t: 2000, T: 2999, s: 'BTC', i: '1h', o: '105', h: '115', l: '102', c: '110', v: '12.5', n: 40 },
    { t: 1000, T: 1999, s: 'BTC', i: '1h', o: '100', h: '108', l: '98', c: '105', v: '10.0', n: 30 },
    { t: 2000, T: 2999, s: 'BTC', i: '1h', o: '105', h: '116', l: '102', c: '112', v: '14.0', n: 45 },
  ];
  const deduped = dedupeAndSortCandles(raw);
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0]!.t, 1000);
  assert.equal(deduped[1]!.c, '112');

  const summary = summariseCandles(deduped);
  assert.equal(summary.count, 2);
  assert.equal(summary.open, 100);
  assert.equal(summary.close, 112);
  assert.equal(summary.high, 116);
  assert.equal(summary.low, 98);
  assert.equal(summary.changePct, 12);
  assert.equal(summary.totalVolume, 24);
  assert.equal(summary.totalTrades, 75);

  const csv = candlesToCsv(deduped);
  assert.match(csv, /^open_time_ms,open_time_iso,close_time_ms,coin,interval,open,high,low,close,volume,trades/);
  assert.equal(csv.trim().split('\n').length, 3);
});

test('funding deduplication, summary, and CSV export', () => {
  const rows: FundingHistory[] = [
    { coin: 'BTC', fundingRate: '0.0000125', premium: '0.0001', time: 2000 },
    { coin: 'BTC', fundingRate: '0.0000125', premium: '0.0001', time: 1000 },
    { coin: 'BTC', fundingRate: '0.0000125', premium: '0.0001', time: 2000 },
  ];
  const deduped = dedupeAndSortFunding(rows);
  assert.equal(deduped.length, 2);
  const sum = summariseFunding(deduped);
  assert.equal(sum.count, 2);
  assert.ok(Math.abs(sum.annualisedAprPct - 10.95) < 0.01);

  const csv = fundingToCsv(deduped);
  assert.match(csv, /^time_ms,time_iso,coin,funding_rate,funding_rate_bps,annualised_apr_pct,premium/);
});

test('fills deduplication, summary, csvEscape, and toJsonl', () => {
  const fills: UserFill[] = [
    {
      coin: 'ETH',
      px: '2000',
      sz: '1.5',
      side: 'B',
      time: 1000,
      startPosition: '0',
      dir: 'Open Long',
      closedPnl: '0',
      hash: '0xabc',
      oid: 1,
      crossed: true,
      fee: '1.2',
      feeToken: 'USDC',
      tid: 10,
    },
    {
      coin: 'ETH',
      px: '2100',
      sz: '1.5',
      side: 'A',
      time: 2000,
      startPosition: '1.5',
      dir: 'Close Long',
      closedPnl: '150',
      hash: '0xdef',
      oid: 2,
      crossed: true,
      fee: '1.26',
      feeToken: 'USDC',
      tid: 11,
    },
  ];
  const deduped = dedupeAndSortFills([...fills, fills[0]!]);
  assert.equal(deduped.length, 2);
  const sum = summariseFills(deduped);
  assert.equal(sum.totalNotionalUsd, 6150);
  assert.equal(sum.realisedPnl, 150);
  assert.deepEqual(sum.coins, ['ETH']);

  assert.equal(csvEscape('a,b"c'), '"a,b""c"');
  assert.equal(toJsonl(deduped).trim().split('\n').length, 2);
});

test('parseArgs extracts command, flags, and boolean switches', () => {
  const parsed = parseArgs(['node', 'cli.js', 'candles', '--coin', 'BTC', '--interval=1h', '--testnet', '--json']);
  assert.equal(parsed.command, 'candles');
  assert.equal(parsed.flags.get('coin'), 'BTC');
  assert.equal(parsed.flags.get('interval'), '1h');
  assert.equal(parsed.flags.get('testnet'), true);
  assert.equal(parsed.flags.get('json'), true);
});
