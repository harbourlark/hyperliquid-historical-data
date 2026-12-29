import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Candle, FundingHistory } from '@siebly/hyperliquid-api';
import { archiveFileName, readArchive, syncArchives, type SyncOptions } from '../src/archive.js';
import { resampleCandles } from '../src/resample.js';

const HOUR = 3_600_000;
const START = Date.UTC(2026, 10, 1);

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'hl-archive-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outDir = join(root, 'archives');
  const candles: Candle[] = Array.from({ length: 12 }, (_, i) => ({
    t: START + i * HOUR,
    T: START + (i + 1) * HOUR - 1,
    s: 'BTC',
    i: '1h',
    o: String(100 + i),
    h: String(105 + i),
    l: String(95 + i),
    c: String(101 + i),
    v: '0.1',
    n: 2,
  }));
  const funding: FundingHistory[] = candles.map((c) => ({
    coin: 'BTC', time: c.t + 10, fundingRate: '0.00001', premium: '0.0001',
  }));
  const state = { now: 0, availableFrom: 0, fail: false, missing: new Set<number>() };
  const calls: { coin: string; startTime: number; endTime: number }[] = [];
  const client = {
    async getCandles(params: { coin: string; startTime: number; endTime: number }): Promise<Candle[]> {
      calls.push(params);
      if (state.fail || params.coin === 'BAD') throw new Error('request failed');
      return candles
        .filter((c, i) => i >= state.availableFrom && !state.missing.has(i)
          && c.t <= START + state.now && c.t >= params.startTime && c.t <= params.endTime)
        .map((c) => ({ ...c, s: params.coin }));
    },
    async getFundingHistory(params: { coin: string; startTime: number; endTime: number }): Promise<FundingHistory[]> {
      calls.push(params);
      if (state.fail) throw new Error('request failed');
      return funding.filter((f) => f.time <= START + state.now
        && f.time >= params.startTime && f.time <= params.endTime).map((f) => ({ ...f }));
    },
  };
  const run = (hours: number, override: Partial<SyncOptions> = {}) => {
    state.now = hours * HOUR;
    return syncArchives({
      coins: ['BTC'], kind: 'candles', interval: '1h',
      startTime: START + hours * HOUR - 2 * HOUR,
      endTime: START + hours * HOUR,
      outDir, write: true, client, ...override,
    });
  };
  const file = (testnet = false) => join(outDir, archiveFileName('candles', 'BTC', '1h', testnet));
  return { root, outDir, candles, state, calls, run, file };
}

test('sync dry run does not create files', async (t) => {
  const f = fixture(t);
  const result = await f.run(3.5, { write: false, startTime: START });
  assert.equal(result.coins[0]!.added, 4);
  assert.equal(existsSync(f.outDir), false);
});

test('incremental sync retains expired candles and refreshes the open candle', async (t) => {
  const f = fixture(t);
  await f.run(3.5, { startTime: START + 1000, csv: true });
  assert.equal(readArchive(f.file()).rows.length, 4);
  f.candles[3]!.c = '110';
  f.state.availableFrom = 3;
  f.calls.length = 0;
  const second = await f.run(6.5, { csv: true });
  const row = second.coins[0]!;
  assert.equal(row.error, undefined);
  assert.deepEqual(f.calls.map((c) => c.startTime), [START + 3 * HOUR]);
  assert.equal(row.added, 3);
  assert.equal(row.updated, 1);
  const archive = readArchive(f.file());
  assert.equal(archive.rows.length, 7);
  assert.ok(archive.kind === 'candles');
  assert.equal(archive.rows[0]!.t, START);
  assert.equal(archive.rows[3]!.c, '110');
  assert.equal(readFileSync(row.csvFile!, 'utf8').trim().split('\n').length, 8);

  const third = await f.run(6.5);
  assert.equal(third.coins[0]!.added, 0);
  assert.equal(third.coins[0]!.updated, 0);
  assert.equal(readArchive(f.file()).rows.length, 7);
});

test('sync backfills earlier data and repairs internal gaps', async (t) => {
  const f = fixture(t);
  f.state.missing.add(3);
  const first = await f.run(4.5, { startTime: START + 2 * HOUR });
  assert.equal(first.coins[0]!.missing, 1);
  f.state.missing.clear();
  const second = await f.run(5.5, { startTime: START, backfill: true, repairGaps: true });
  assert.equal(second.coins[0]!.missing, 0);
  assert.equal(readArchive(f.file()).rows.length, 6);
});

test('closed-only sync excludes unfinished candles', async (t) => {
  const f = fixture(t);
  await f.run(2.5, { startTime: START });
  const closed = await f.run(2.5, { closedOnly: true });
  assert.equal(closed.coins[0]!.removed, 1);
  assert.equal(readArchive(f.file()).rows.length, 2);
  await f.run(3.5, { closedOnly: true });
  assert.equal(readArchive(f.file()).rows.length, 3);
});

test('funding sync merges overlapping rows without duplicates', async (t) => {
  const f = fixture(t);
  const first = await f.run(2.5, { kind: 'funding', startTime: START });
  const second = await f.run(5.5, { kind: 'funding' });
  assert.equal(first.coins[0]!.totalRows, 3);
  assert.equal(second.coins[0]!.added, 3);
  assert.equal(readArchive(second.coins[0]!.file).rows.length, 6);
});

test('failed requests, corrupt archives and locks leave stored data unchanged', async (t) => {
  const f = fixture(t);
  await f.run(2.5, { startTime: START });
  const original = readFileSync(f.file(), 'utf8');

  f.state.fail = true;
  const failed = await f.run(4.5);
  assert.match(failed.coins[0]!.error!, /request failed/);
  assert.equal(readFileSync(f.file(), 'utf8'), original);
  assert.equal(existsSync(f.file() + '.lock'), false);
  f.state.fail = false;

  writeFileSync(f.file() + '.lock', '123');
  const locked = await f.run(4.5);
  assert.match(locked.coins[0]!.error!, /locked/);
  assert.equal(existsSync(f.file() + '.lock'), true);
  rmSync(f.file() + '.lock');

  const parsed = JSON.parse(original);
  writeFileSync(f.file(), JSON.stringify({ ...parsed, network: 'testnet' }));
  assert.match((await f.run(4.5)).coins[0]!.error!, /different coin, network/);

  writeFileSync(f.file(), '{broken');
  assert.match((await f.run(4.5)).coins[0]!.error!, /Invalid archive/);
  assert.equal(readFileSync(f.file(), 'utf8'), '{broken');
});

test('sync isolates coin failures and separates networks and encoded market names', async (t) => {
  const f = fixture(t);
  const result = await f.run(2.5, { coins: ['BAD', 'BTC'], startTime: START });
  assert.match(result.coins[0]!.error!, /request failed/);
  assert.equal(result.coins[1]!.written, true);
  await f.run(1.5, { testnet: true, startTime: START });
  assert.equal(readArchive(f.file(true)).rows.length, 2);
  assert.equal(readArchive(f.file()).rows.length, 3);
  const names = ['HYPE/USDC', 'HYPE_USDC', 'HYPE%2FUSDC'].map((c) => archiveFileName('candles', c, '1h'));
  assert.equal(new Set(names).size, 3);
});

test('resampling aggregates OHLCV and handles incomplete periods', (t) => {
  const f = fixture(t);
  const input = [...f.candles.slice(0, 9)];
  input.splice(5, 1);
  const result = resampleCandles(input, '1h', '4h');
  assert.equal(result.candles.length, 1);
  assert.equal(result.incomplete, 2);
  assert.equal(result.omitted, 2);
  assert.deepEqual(result.candles[0], {
    t: START, T: START + 4 * HOUR - 1, s: 'BTC', i: '4h',
    o: '100', h: '108', l: '95', c: '104', v: '0.4', n: 8,
  });
  assert.equal(resampleCandles(input, '1h', '4h', { includeIncomplete: true }).candles.length, 3);
  assert.throws(() => resampleCandles(f.candles, '1h', '15m'), /Cannot resample/);
  assert.throws(() => resampleCandles([], '8h', '12h'), /Cannot resample/);

  const february = Array.from({ length: 28 }, (_, i): Candle => ({
    ...f.candles[0]!, i: '1d',
    t: Date.UTC(2028, 1, 1 + i),
    T: Date.UTC(2028, 1, 2 + i) - 1,
  }));
  const monthly = resampleCandles(february, '1d', '1M');
  assert.equal(monthly.candles.length, 0);
  february.push({ ...february[0]!, t: Date.UTC(2028, 1, 29), T: Date.UTC(2028, 2, 1) - 1 });
  assert.equal(resampleCandles(february, '1d', '1M').candles[0]!.T, Date.UTC(2028, 2, 1) - 1);
});

test('offline export filters archives and protects the source file', async (t) => {
  const f = fixture(t);
  await f.run(8.5, { startTime: START });
  const cli = (...args: string[]) => spawnSync(process.execPath, ['dist/src/cli.js', ...args], {
    cwd: process.cwd(), encoding: 'utf8',
  });
  const exported = cli('export', '--file', f.file(), '--resample', '4h', '--format', 'json');
  assert.equal(exported.status, 0, exported.stderr);
  assert.equal(JSON.parse(exported.stdout).length, 2);
  assert.match(exported.stderr, /Omitted 1 incomplete/);

  const filtered = cli('export', '--file', f.file(), '--from', String(START + HOUR),
    '--to', String(START + 2 * HOUR), '--format', 'jsonl');
  assert.equal(filtered.status, 0, filtered.stderr);
  assert.equal(filtered.stdout.trim().split('\n').length, 2);

  const original = readFileSync(f.file(), 'utf8');
  const overwrite = cli('export', '--file', f.file(), '--out', f.file());
  assert.equal(overwrite.status, 1);
  assert.equal(readFileSync(f.file(), 'utf8'), original);

  const invalid = cli('sync', '--days', 'oops');
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /positive number/);
});
