import test from 'node:test';
import assert from 'node:assert/strict';
import type { Candle, FundingHistory } from '@siebly/hyperliquid-api';
import {
  CANDLE_PAGE_SIZE,
  fetchHistoricalCandles,
  fetchHistoricalFunding,
  type CandleSource,
  type FundingSource,
} from '../src/fetchers.js';
import {
  candleWindowCoverage,
  detectCandleGaps,
  detectFundingGaps,
  formatGapLine,
  fundingWindowCoverage,
} from '../src/quality.js';
import {
  candlesToCsv,
  dedupeAndSortCandles,
  dedupeAndSortFunding,
  fundingToCsv,
  parseCoinList,
  summariseFunding,
  toJsonl,
} from '../src/utils.js';
import {
  batchFileName,
  batchSummaryToCsv,
  combineCsv,
  combineJsonl,
  renderBatchTable,
  serialiseRows,
  type BatchResult,
} from '../src/batch.js';

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);

function candle(t: number, coin = 'BTC', interval: Candle['i'] = '1h'): Candle {
  return { t, T: t + H - 1, s: coin, i: interval, o: '100', h: '110', l: '90', c: '105', v: '10', n: 5 };
}

function funding(time: number, rate: string, coin = 'BTC'): FundingHistory {
  return { coin, fundingRate: rate, premium: '0.0001', time };
}

/** Builds an hourly candle series, optionally dropping some indexes. */
function series(count: number, skip: number[] = [], start = T0): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < count; i += 1) {
    if (!skip.includes(i)) out.push(candle(start + i * H));
  }
  return out;
}

test('candle pagination walks forward in pages, dedupes overlaps, and sorts by open time', async () => {
  const all = series(10_000);
  const calls: Array<{ startTime: number; endTime: number }> = [];
  const client: CandleSource = {
    async getCandles({ startTime, endTime }) {
      calls.push({ startTime, endTime });
      // Return overlapping rows (one candle before startTime) to exercise deduplication.
      return all.filter((c) => c.t >= startTime - H && c.t <= endTime).slice(0, 5_000);
    },
  };
  const startTime = T0;
  const endTime = T0 + 9_999 * H;
  const result = await fetchHistoricalCandles({ coin: 'btc', interval: '1h', startTime, endTime, client, maxPages: 10 });
  assert.equal(result.length, 10_000);
  assert.ok(calls.length >= 3, 'expected several pages, got ' + calls.length);
  for (let i = 1; i < result.length; i += 1) {
    assert.equal(result[i]!.t - result[i - 1]!.t, H);
  }
  assert.equal(detectCandleGaps(result, '1h').missing, 0);
  assert.ok(CANDLE_PAGE_SIZE < 5_000);
});

test('candle pagination skips empty leading windows and stops when no later candles exist', async () => {
  const available = series(100, [], T0 + 5_000 * H);
  let calls = 0;
  const client: CandleSource = {
    async getCandles({ startTime, endTime }) {
      calls += 1;
      return available.filter((c) => c.t >= startTime && c.t <= endTime);
    },
  };
  const result = await fetchHistoricalCandles({
    coin: 'BTC',
    interval: '1h',
    startTime: T0,
    endTime: T0 + 5_200 * H,
    client,
  });
  assert.equal(result.length, 100);
  assert.equal(result[0]!.t, T0 + 5_000 * H);
  assert.ok(calls <= 4, 'probe should avoid scanning every empty page, calls=' + calls);

  let emptyCalls = 0;
  const empty: CandleSource = {
    async getCandles() {
      emptyCalls += 1;
      return [];
    },
  };
  const none = await fetchHistoricalCandles({ coin: 'BTC', interval: '1m', startTime: T0, endTime: T0 + 100_000 * 60_000, client: empty });
  assert.equal(none.length, 0);
  assert.ok(emptyCalls <= 2, 'empty history should stop after the probe, calls=' + emptyCalls);
});

test('funding pagination follows the 500 row page size and removes duplicates', async () => {
  const rows: FundingHistory[] = [];
  for (let i = 0; i < 1_300; i += 1) rows.push(funding(T0 + i * H + 42, '0.0000125'));
  const calls: number[] = [];
  const client: FundingSource = {
    async getFundingHistory({ startTime, endTime }) {
      calls.push(startTime);
      return rows.filter((r) => r.time >= startTime && r.time <= endTime).slice(0, 500);
    },
  };
  const result = await fetchHistoricalFunding({ coin: 'BTC', startTime: T0, endTime: T0 + 1_300 * H, client });
  assert.equal(result.length, 1_300);
  assert.equal(calls.length, 3);
  assert.equal(detectFundingGaps(result).missing, 0);
});

test('deduplication keeps the latest row per timestamp', () => {
  const deduped = dedupeAndSortCandles([candle(T0 + H), candle(T0), { ...candle(T0 + H), c: '999' }]);
  assert.deepEqual(deduped.map((c) => c.t), [T0, T0 + H]);
  assert.equal(deduped[1]!.c, '999');

  const f = dedupeAndSortFunding([funding(T0 + H + 10, '0.1'), funding(T0 + 5, '0.2'), funding(T0 + H + 10, '0.3')]);
  assert.equal(f.length, 2);
  assert.equal(f[1]!.fundingRate, '0.3');
});

test('candle gap detection counts missing intervals and lists gaps largest first', () => {
  const candles = series(48, [10, 11, 12, 30]);
  const report = detectCandleGaps(candles, '1h');
  assert.equal(report.rows, 44);
  assert.equal(report.expected, 48);
  assert.equal(report.missing, 4);
  assert.equal(report.gapCount, 2);
  assert.equal(report.gaps[0]!.missing, 3);
  assert.equal(report.gaps[0]!.after, new Date(T0 + 9 * H).toISOString());
  assert.equal(report.gaps[0]!.before, new Date(T0 + 13 * H).toISOString());
  assert.ok(Math.abs(report.coveragePct - (44 / 48) * 100) < 1e-9);

  const clean = detectCandleGaps(series(24), '1h');
  assert.equal(clean.missing, 0);
  assert.equal(clean.coveragePct, 100);

  const empty = detectCandleGaps([], '1h');
  assert.equal(empty.rows, 0);
  assert.equal(empty.coveragePct, 0);
});

test('gap detection works for 5m, 1d, and monthly candles', () => {
  const five: Candle[] = [0, 1, 3, 4].map((i) => candle(T0 + i * 300_000, 'ETH', '5m'));
  assert.equal(detectCandleGaps(five, '5m').missing, 1);
  const daily: Candle[] = [0, 1, 2, 5].map((i) => candle(T0 + i * 86_400_000, 'ETH', '1d'));
  assert.equal(detectCandleGaps(daily, '1d').missing, 2);
  const monthly: Candle[] = [Date.UTC(2026, 8, 4), Date.UTC(2026, 9, 4), Date.UTC(2026, 11, 3)].map((t) => candle(t, 'BTC', '1M'));
  assert.equal(detectCandleGaps(monthly, '1M').missing, 1);
});

test('funding gap detection ignores millisecond offsets after the hour', () => {
  const rows = [7, 31, 261, 0, 88].map((off, i) => funding(T0 + i * H + off, '0.0000125'));
  assert.equal(detectFundingGaps(rows).missing, 0);
  const withGap = [0, 1, 4, 5].map((i) => funding(T0 + i * H + 15, '0.0000125'));
  const report = detectFundingGaps(withGap);
  assert.equal(report.missing, 2);
  assert.equal(report.gapCount, 1);
});

test('window coverage reports history that starts late without flagging partial first intervals', () => {
  const end = T0 + 72 * H + 1_800_000;
  const start = T0 + 1_800_000;
  const full = series(72, [], T0 + H);
  const cov = candleWindowCoverage(full, '1h', start, end);
  assert.equal(cov.missingBefore, 0);

  const late = series(20, [], T0 + 53 * H);
  const lateCov = candleWindowCoverage(late, '1h', start, end);
  assert.equal(lateCov.missingBefore, 52);

  const line = formatGapLine(detectCandleGaps(late, '1h'), lateCov);
  assert.match(line, /0 missing intervals in 0 gaps/);
  assert.match(line, /52 requested intervals before the first row/);

  const fcov = fundingWindowCoverage([funding(T0 + H + 20, '0.0000125')], T0 + 1_800_000, T0 + 2 * H);
  assert.equal(fcov.missingBefore, 0);
});

test('funding summary computes mean, median, min, max, annualised APR, and sign counts', () => {
  const rows = [
    funding(T0, '0.0000125'),
    funding(T0 + H, '-0.0000100'),
    funding(T0 + 2 * H, '0.0000200'),
    funding(T0 + 3 * H, '0.0000000'),
  ];
  const s = summariseFunding(rows);
  assert.equal(s.count, 4);
  assert.ok(Math.abs(s.meanHourlyRate - 0.000005625) < 1e-12);
  assert.ok(Math.abs(s.annualisedAprPct - 0.000005625 * 24 * 365 * 100) < 1e-9);
  assert.equal(s.minRate, -0.00001);
  assert.equal(s.maxRate, 0.00002);
  assert.ok(Math.abs(s.medianHourlyRate - 0.00000625) < 1e-12);
  assert.equal(s.positiveCount, 2);
  assert.equal(s.negativeCount, 1);
  assert.ok(Math.abs(s.minAnnualisedAprPct - -8.76) < 1e-9);
  assert.ok(Math.abs(s.maxAnnualisedAprPct - 17.52) < 1e-9);
  assert.ok(Math.abs(s.cumulativePct - 0.00225) < 1e-12);

  const odd = summariseFunding([funding(T0, '0.3'), funding(T0 + H, '0.1'), funding(T0 + 2 * H, '0.2')]);
  assert.equal(odd.medianHourlyRate, 0.2);

  const empty = summariseFunding([]);
  assert.equal(empty.medianHourlyRate, 0);
  assert.equal(empty.positiveCount, 0);
});

test('CSV, JSON, and JSONL serialisation produce parseable output', () => {
  const candles = series(3);
  const csv = serialiseRows(candles, 'csv', candlesToCsv);
  assert.equal(csv, candlesToCsv(candles));
  assert.equal(csv.trim().split('\n').length, 4);

  const json = serialiseRows(candles, 'json', candlesToCsv);
  assert.equal((JSON.parse(json) as Candle[]).length, 3);

  const jsonl = serialiseRows(candles, 'jsonl', candlesToCsv);
  const lines = jsonl.trim().split('\n');
  assert.equal(lines.length, 3);
  assert.equal((JSON.parse(lines[2]!) as Candle).t, T0 + 2 * H);

  const frows = [funding(T0, '0.0000125'), funding(T0 + H, '-0.0000100')];
  assert.equal(serialiseRows(frows, 'jsonl', fundingToCsv), toJsonl(frows));
  assert.match(serialiseRows(frows, 'csv', fundingToCsv), /^time_ms,time_iso,coin,funding_rate/);
  assert.equal(serialiseRows([], 'jsonl', candlesToCsv), '');
});

test('combined outputs merge coins with a single CSV header', () => {
  const btc = candlesToCsv(series(2, [], T0));
  const eth = candlesToCsv([candle(T0, 'ETH'), candle(T0 + H, 'ETH')]);
  const merged = combineCsv([btc, eth]);
  const lines = merged.trim().split('\n');
  assert.equal(lines.length, 5);
  assert.equal(lines.filter((l) => l.startsWith('open_time_ms')).length, 1);

  const jsonl = combineJsonl([series(2), [candle(T0, 'ETH')]]);
  assert.equal(jsonl.trim().split('\n').length, 3);
});

test('parseCoinList normalises, dedupes, and rejects empty lists', () => {
  assert.deepEqual(parseCoinList('btc, ETH,,sol,BTC'), ['BTC', 'ETH', 'SOL']);
  assert.deepEqual(parseCoinList('kPEPE'), ['KPEPE']);
  assert.throws(() => parseCoinList(' , '));
  assert.equal(batchFileName('candles', 'BTC', '1h', 'jsonl'), 'BTC_candles_1h.jsonl');
  assert.equal(batchFileName('funding', 'ETH', '1h', 'csv'), 'ETH_funding.csv');
});

test('batch summary table and CSV list every coin', () => {
  const result: BatchResult = {
    network: 'mainnet',
    kind: 'funding',
    interval: '1h',
    format: 'csv',
    mode: 'dry-run',
    startTime: new Date(T0).toISOString(),
    endTime: new Date(T0 + 24 * H).toISOString(),
    coins: [
      {
        coin: 'BTC', rows: 24, firstTime: new Date(T0).toISOString(), lastTime: new Date(T0 + 23 * H).toISOString(),
        missing: 0, gapCount: 0, coveragePct: 100, missingBefore: 0, missingAfter: 0, changePct: null,
        meanAnnualisedAprPct: 10.95, minAnnualisedAprPct: 10.95, maxAnnualisedAprPct: 10.95, file: 'data/BTC_funding.csv', written: false,
      },
      {
        coin: 'ETH', rows: 22, firstTime: new Date(T0).toISOString(), lastTime: new Date(T0 + 23 * H).toISOString(),
        missing: 2, gapCount: 1, coveragePct: 91.67, missingBefore: 0, missingAfter: 0, changePct: null,
        meanAnnualisedAprPct: 5.1, minAnnualisedAprPct: -2, maxAnnualisedAprPct: 11, file: 'data/ETH_funding.csv', written: false,
      },
    ],
    combinedFile: null,
    totalRows: 46,
  };
  const table = renderBatchTable(result);
  assert.match(table, /batch hourly funding download/);
  assert.match(table, /BTC/);
  assert.match(table, /ETH/);
  assert.match(table, /Total rows: 46 across 2 coins/);

  const csv = batchSummaryToCsv(result);
  assert.equal(csv.trim().split('\n').length, 3);
  assert.match(csv, /^coin,kind,rows/);
  assert.match(csv, /ETH,funding,22/);
});
