import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { CandleArchive } from '../src/archive.js';
import { alignCandleArchives } from '../src/align.js';

const HOUR = 3_600_000;
const START = Date.UTC(2026, 10, 1);

function archive(coin: string, hours: number[], interval: '1h' | '15m' = '1h'): CandleArchive {
  const step = interval === '1h' ? HOUR : HOUR / 4;
  return {
    schemaVersion: 1,
    network: 'mainnet',
    coin,
    kind: 'candles',
    interval,
    updatedAt: new Date(START + 4 * HOUR + 1000).toISOString(),
    rows: hours.map((h) => {
      const t = START + h * HOUR;
      return { t, T: t + step - 1, s: coin, i: interval, o: '10', h: '12', l: '9', c: String(11 + h), v: '2', n: 1 };
    }),
  };
}

test('aligns candle archives and preserves missing outer values', () => {
  const btc = archive('BTC', [0, 1, 2, 3, 4]);
  const eth = archive('ETH', [0, 2, 3, 4]);
  const inner = alignCandleArchives([btc, eth]);
  assert.deepEqual(inner.rows.map((r) => r.openTime), [0, 2, 3].map((h) => START + h * HOUR));
  const outer = alignCandleArchives([btc, eth], { join: 'outer', includeOpen: true });
  assert.equal(outer.rows.length, 5);
  assert.equal(outer.rows[1]!.values.ETH, null);
  assert.equal(outer.rows[4]!.values.BTC, '15');

  const four = alignCandleArchives([btc, eth], { resample: '2h', field: 'volume' });
  assert.deepEqual(four.rows.map((r) => [r.openTime, r.values.BTC, r.values.ETH]), [
    [START + 2 * HOUR, '4', '4'],
  ]);
  assert.throws(() => alignCandleArchives([btc, { ...eth, network: 'testnet' }]), /Mainnet and Testnet/);
  assert.throws(() => alignCandleArchives([btc, btc]), /Duplicate market/);
  assert.throws(() => alignCandleArchives([btc, archive('SOL', [], '15m')]), /different intervals/);
});

test('align CLI exports offline and protects source archives', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hl-align-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = join(root, 'a.archive.json');
  const b = join(root, 'b.archive.json');
  writeFileSync(a, JSON.stringify(archive('BTC', [0, 1])));
  writeFileSync(b, JSON.stringify(archive('@107', [0, 1])));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [resolve('dist/src/cli.js'), 'align', a, b, ...args], { encoding: 'utf8' });
  const csv = run('--format', 'csv');
  assert.equal(csv.status, 0, csv.stderr);
  assert.equal(
    csv.stdout,
    'open_time_ms,open_time_iso,BTC,@107\n' +
    START + ',2026-11-01T00:00:00.000Z,11,11\n' +
    (START + HOUR) + ',2026-11-01T01:00:00.000Z,12,12\n',
  );
  const before = readFileSync(a, 'utf8');
  const bad = run('--out', a);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /must not overwrite/);
  assert.equal(readFileSync(a, 'utf8'), before);
});
