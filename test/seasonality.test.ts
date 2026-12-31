import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { CandleArchive } from '../src/archive.js';
import { analyseSeasonality } from '../src/seasonality.js';

const HOUR = 3_600_000;
// Sunday 1 November 2026, 23:00 UTC.
const START = Date.UTC(2026, 10, 1, 23);

function archive(): CandleArchive {
  return {
    schemaVersion: 1,
    network: 'mainnet',
    coin: 'BTC',
    kind: 'candles',
    interval: '1h',
    updatedAt: new Date(START + 26 * HOUR).toISOString(),
    rows: [0, 1, 24, 25, 26].map((h, index) => {
      const closes = [110, 100, 90, 100, 120];
      const t = START + h * HOUR;
      return {
        t, T: t + HOUR - 1, s: 'BTC', i: '1h',
        o: '100', h: '120', l: '80', c: String(closes[index]), v: '2', n: 3,
      };
    }),
  };
}

test('summarises completed candles by UTC hour, weekday and month', () => {
  const a = archive();
  a.rows.push({ ...a.rows[0]! });
  const hours = analyseSeasonality(a);
  assert.equal(hours.candles, 4);
  assert.equal(hours.excludedOpenCandles, 1);
  assert.deepEqual(hours.rows.map((r) => r.label), ['00:00', '23:00']);
  assert.equal(hours.rows[1]!.averageReturnPercent, 0);
  assert.equal(hours.rows[1]!.averageRangePercent, 40);
  assert.equal(hours.rows[1]!.positiveCandlesPercent, 50);
  assert.equal(hours.rows[1]!.totalVolume, 4);
  assert.equal(hours.rows[1]!.totalTrades, 6);

  const days = analyseSeasonality(a, { by: 'weekday' });
  assert.deepEqual(days.rows.map((r) => [r.label, r.candles]), [['Monday', 2], ['Tuesday', 1], ['Sunday', 1]]);
  assert.equal(analyseSeasonality(a, { by: 'month' }).rows[0]!.label, 'November');
  assert.equal(analyseSeasonality(a, { includeOpen: true }).candles, 5);
  assert.equal(analyseSeasonality(a, { from: START + HOUR, to: START + 24 * HOUR }).candles, 2);
  assert.deepEqual(analyseSeasonality({ ...a, rows: [] }).rows, []);
  assert.throws(() => analyseSeasonality({ ...a, interval: '1d' }), /one hour or less/);
  assert.throws(() => analyseSeasonality(a, { from: 2, to: 1 }), /Invalid time range/);
  assert.throws(() => analyseSeasonality({
    schemaVersion: 1, network: 'mainnet', coin: 'BTC', kind: 'funding',
    updatedAt: a.updatedAt, rows: [],
  }), /only candle archives/);
});

test('seasonality CLI works offline and protects its source archive', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hl-seasonality-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'a.archive.json');
  const original = JSON.stringify(archive());
  writeFileSync(file, original);
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [resolve('dist/src/cli.js'), 'seasonality', file, ...args], { encoding: 'utf8' });
  const json = run('--by', 'weekday', '--format', 'json');
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).rows.length, 3);
  const out = join(root, 'out.csv');
  assert.equal(run('--out', out).status, 0);
  assert.equal(readFileSync(out, 'utf8').trim().split('\n').length, 3);
  assert.equal(run('--format', 'jsonl').stdout.trim().split('\n').length, 2);
  assert.notEqual(run('--out', file).status, 0);
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.notEqual(run('--by', 'year').status, 0);
  assert.notEqual(run('--unknown', '1').status, 0);
});
