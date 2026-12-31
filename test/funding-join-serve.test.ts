import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { CandleArchive, FundingArchive } from '../src/archive.js';
import { joinCandlesWithFunding } from '../src/funding-join.js';
import { createArchiveServer } from '../src/serve.js';

interface Page { total: number; nextOffset: number | null; rows: { t: number }[]; }
const HOUR = 3_600_000;
const START = Date.UTC(2026, 10, 1);

function candles(): CandleArchive {
  return {
    schemaVersion: 1, network: 'mainnet', coin: 'BTC', kind: 'candles', interval: '15m',
    updatedAt: new Date(START + 4 * HOUR + 60_000).toISOString(),
    rows: Array.from({ length: 17 }, (_, i) => {
      const t = START + i * HOUR / 4;
      return { t, T: t + HOUR / 4 - 1, s: 'BTC', i: '15m', o: '100', h: '120', l: '90', c: '110', v: '2', n: 1 };
    }),
  };
}

function funding(): FundingArchive {
  return {
    schemaVersion: 1, network: 'mainnet', coin: 'BTC', kind: 'funding',
    updatedAt: new Date(START + 4 * HOUR).toISOString(),
    rows: [0, 1, 3, 4].map((h) => ({
      coin: 'BTC', time: START + h * HOUR + 20,
      fundingRate: String((h + 1) / 10_000), premium: '-0.0001',
    })),
  };
}

test('joins funding without using future rates and distinguishes missing records', () => {
  const result = joinCandlesWithFunding(candles(), funding(), { resample: '1h' });
  assert.equal(result.rows.length, 4);
  assert.equal(result.excludedOpenCandles, 1);
  assert.deepEqual(result.rows.map((r) => r.funding_count), [1, 1, 0, 1]);
  assert.deepEqual(result.rows.map((r) => r.missing_funding_count), [0, 0, 1, 0]);
  assert.equal(result.rows[2]!.funding_rate_sum, null);
  assert.equal(result.rows[2]!.last_funding_rate, 0.0002);
  assert.equal(result.rows[3]!.cumulative_funding_rate, 0.0007);

  const four = joinCandlesWithFunding(candles(), funding(), { resample: '4h' }).rows[0]!;
  assert.equal(four.expected_funding_count, 4);
  assert.equal(four.funding_rate_sum, 0.0007);
  assert.equal(four.last_funding_rate, 0.0004);
  assert.equal(four.funding_complete, false);

  const small = joinCandlesWithFunding(candles(), funding());
  assert.equal(small.rows[1]!.expected_funding_count, 0);
  assert.equal(small.rows[1]!.funding_rate_sum, 0);
  assert.equal(small.rows[1]!.last_funding_rate, 0.0001);

  const complete = joinCandlesWithFunding(candles(), funding(), { resample: '1h', requireComplete: true });
  assert.equal(complete.rows.length, 3);
  assert.equal(complete.omittedMissingFunding, 1);
  assert.equal(joinCandlesWithFunding(candles(), funding(), { includeOpen: true, resample: '4h' }).rows.length, 2);
  const filtered = joinCandlesWithFunding(candles(), funding(), { resample: '1h', from: START + HOUR, to: START + 2 * HOUR });
  assert.equal(filtered.rows.length, 2);
  assert.equal(filtered.rows[0]!.cumulative_funding_rate, 0.0002);
});

test('deduplicates funding and rejects incompatible archives', () => {
  const f = funding();
  f.rows.push({ ...f.rows[0]!, time: f.rows[0]!.time + 1, fundingRate: '-0.0003' });
  f.rows.reverse();
  assert.equal(joinCandlesWithFunding(candles(), f, { resample: '1h' }).rows[0]!.funding_rate_sum, -0.0003);
  assert.throws(() => joinCandlesWithFunding(candles(), { ...funding(), network: 'testnet' }), /same network/);
  assert.throws(() => joinCandlesWithFunding(candles(), { ...funding(), coin: 'ETH' }), /same coin/);
  assert.throws(() => joinCandlesWithFunding(funding(), candles()), /first archive/);
  assert.throws(() => joinCandlesWithFunding(candles(), funding(), { from: 2, to: 1 }), /Invalid time range/);
  assert.deepEqual(joinCandlesWithFunding({ ...candles(), rows: [] }, { ...funding(), rows: [] }).rows, []);
});

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'hl-join-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const c = join(root, 'BTC_mainnet_candles_15m.archive.json');
  const f = join(root, 'BTC_mainnet_funding.archive.json');
  writeFileSync(c, JSON.stringify(candles()));
  writeFileSync(f, JSON.stringify(funding()));
  return { root, c, f };
}

test('join-funding CLI exports data and protects source archives', (t) => {
  const { root, c, f } = fixture(t);
  const original = readFileSync(c, 'utf8');
  const run = (...args: string[]) => spawnSync(process.execPath, [
    resolve('dist/src/cli.js'), 'join-funding', c, f, ...args,
  ], { encoding: 'utf8' });
  const csv = run('--resample', '1h');
  assert.equal(csv.status, 0, csv.stderr);
  assert.equal(csv.stdout.trim().split('\n').length, 5);
  const json = run('--format', 'json', '--resample', '4h');
  assert.equal(JSON.parse(json.stdout).rows.length, 1);
  assert.equal(run('--format', 'jsonl').stdout.trim().split('\n').length, 16);
  const out = join(root, 'joined.csv');
  assert.equal(run('--out', out, '--resample', '1h').status, 0);
  assert.equal(readFileSync(out, 'utf8'), csv.stdout);
  assert.notEqual(run('--out', c).status, 0);
  assert.notEqual(run('--out', f).status, 0);
  const hard = join(root, 'hardlink');
  linkSync(c, hard);
  assert.notEqual(run('--out', hard).status, 0);
  assert.equal(readFileSync(c, 'utf8'), original);
  assert.notEqual(run('--unknown', '1').status, 0);
});

async function listen(t: { after(fn: () => Promise<void>): void }, server: Server): Promise<number> {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise<void>((done) => {
    server.closeAllConnections();
    server.close(() => done());
  }));
  return (server.address() as AddressInfo).port;
}

test('local REST API serves, filters and refreshes historical archives', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hl-serve-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const c = join(root, 'BTC_mainnet_candles_15m.archive.json');
  writeFileSync(c, JSON.stringify(candles()));
  writeFileSync(join(root, 'BTC_mainnet_funding.archive.json'), JSON.stringify(funding()));
  writeFileSync(join(root, 'xyz%3ATSL_mainnet_candles_15m.archive.json'), JSON.stringify({
    ...candles(), coin: 'xyz:TSL', rows: candles().rows.map((r) => ({ ...r, s: 'xyz:TSL' })),
  }));
  writeFileSync(join(root, 'unrelated.json'), '{"private":true}');
  const port = await listen(t, createArchiveServer(root, { corsOrigins: ['http://localhost:3000'] }));
  const base = 'http://127.0.0.1:' + port;
  const get = (path: string) => fetch(base + path);
  const list = await (await get('/archives')).json() as { archives: { id: string; url: string }[] };
  assert.equal(list.archives.length, 3);
  for (const entry of list.archives) assert.equal((await get(entry.url)).status, 200);

  const url = '/data?coin=btc&interval=15m';
  const page = await (await get(url + '&resample=1h&limit=2&order=desc')).json() as Page;
  assert.equal(page.total, 4);
  assert.equal(page.nextOffset, 2);
  assert.equal(page.rows[0]!.t, START + 3 * HOUR);
  const second = await (await get(url + '&resample=1h&limit=2&offset=2&order=desc')).json() as Page;
  assert.equal(second.nextOffset, null);
  assert.equal(second.rows[1]!.t, START);

  const open = await (await get(url + '&includeOpen=true')).json() as Page;
  assert.equal(open.total, 17);
  const openResampled = await (await get(url + '&resample=4h&includeOpen=true')).json() as Page;
  assert.equal(openResampled.total, 2);

  const joined = await (await get('/candles-funding?coin=BTC&interval=15m&resample=1h&requireComplete=true')).json() as Page;
  assert.equal(joined.total, 3);
  assert.deepEqual(joined.rows, joinCandlesWithFunding(candles(), funding(), {
    resample: '1h', requireComplete: true,
  }).rows);

  const csv = await get(url + '&limit=1&format=csv');
  assert.match(csv.headers.get('content-type') ?? '', /text\/csv/);
  assert.equal((await csv.text()).trim().split('\n').length, 2);
  const fundingCsv = await get('/data?coin=BTC&kind=funding&format=csv');
  assert.equal((await fundingCsv.text()).trim().split('\n').length, 5);
  const jsonl = await get('/candles-funding?coin=BTC&interval=15m&resample=4h&format=jsonl');
  assert.equal(JSON.parse((await jsonl.text()).trim()).coin, 'BTC');
  const joinedCsv = await get('/candles-funding?coin=BTC&interval=15m&resample=4h&format=csv');
  assert.match(await joinedCsv.text(), /funding_rate_sum/);

  assert.equal((await get(url + '&limit=0')).status, 400);
  assert.equal((await get(url + '&unknown=1')).status, 400);
  assert.equal((await get(url + '&coin=ETH')).status, 400);
  assert.equal((await get(url + '&resample=1m')).status, 400);
  assert.equal((await get('/data?coin=BTC&kind=funding&resample=1h')).status, 400);
  assert.equal((await get(url + '&network=testnet')).status, 404);
  assert.equal((await get('/archives/unrelated.json')).status, 404);
  assert.equal((await get('/archives/..%2Funrelated.json')).status, 404);
  assert.equal((await fetch(base + '/archives', { method: 'POST' })).status, 405);
  const head = await fetch(base + '/health', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');

  const cors = await fetch(base + '/health', { headers: { Origin: 'http://localhost:3000' } });
  assert.equal(cors.headers.get('access-control-allow-origin'), 'http://localhost:3000');
  assert.equal((await fetch(base + '/health', { headers: { Origin: 'https://example.com' } })).status, 403);
  const badHost = await new Promise<number | undefined>((done, reject) => {
    const req = request(base + '/health', { headers: { Host: 'example.com' } }, (res) => {
      res.resume();
      done(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(badHost, 403);

  const updated = candles();
  updated.rows = updated.rows.slice(0, 4);
  writeFileSync(c, JSON.stringify(updated));
  assert.equal(((await (await get(url)).json()) as Page).total, 4);

  const duplicate = join(root, 'duplicate.archive.json');
  writeFileSync(duplicate, JSON.stringify(updated));
  assert.equal((await get(url)).status, 409);
  writeFileSync(duplicate, 'invalid');
  assert.equal((await get('/archives')).status, 500);
  rmSync(duplicate);
  assert.equal((await get('/archives')).status, 200);
});
