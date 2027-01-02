import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import type { Candle, FundingHistory } from '@siebly/hyperliquid-api';
import { readArchive, type CandleArchive, type FundingArchive } from '../src/archive.js';
import { diffArchives, mergeArchives } from '../src/merge.js';

const HOUR = 3_600_000;
const START = Date.parse('2026-12-01T00:00:00Z');
function candle(i: number, close = '100'): Candle {
  return { t: START + i * HOUR, T: START + (i + 1) * HOUR - 1, s: 'BTC', i: '1h',
    o: '100', h: '120', l: '90', c: close, v: '10', n: 5 };
}
function archive(hours: number, rows: Candle[]): CandleArchive {
  return { schemaVersion: 1, kind: 'candles', network: 'mainnet', coin: 'BTC',
    interval: '1h', updatedAt: new Date(START + hours * HOUR).toISOString(), rows };
}

test('diff reports added, removed and changed archive rows', () => {
  const a = archive(5, [candle(0), candle(1), candle(2)]);
  const b = archive(5, [candle(1, '110'), candle(2), candle(3)]);
  const diff = diffArchives(a, b);
  assert.deepEqual(diff.summary, { added: 1, removed: 1, changed: 1, unchanged: 1 });
  assert.deepEqual(diff.changes[1]!.fields, [{ field: 'c', before: '100', after: '110' }]);
  assert.equal(diffArchives(a, a).identical, true);
});

test('merge combines ranges and prefers closed candles', () => {
  const a = archive(1.5, [candle(0), candle(1, '101')]);
  const b = archive(4.5, [candle(1, '110'), candle(3), candle(4, '105')]);
  const result = mergeArchives([b, a]);
  assert.deepEqual(result.archive.rows, [candle(0), candle(1, '110'), candle(3)]);
  assert.equal(result.summary.openCandlesExcluded, 1);
  assert.equal(result.gaps.missing, 1);
  const withOpen = mergeArchives([a, b], { includeOpen: true });
  assert.equal(withOpen.archive.rows.length, 4);
});

test('merge preserves open status and resolves conflicting rows', () => {
  const a = archive(1.5, [candle(0), candle(1, '101')]);
  const b = archive(5, [candle(0), candle(2)]);
  assert.equal(Date.parse(mergeArchives([a, b], { includeOpen: true }).archive.updatedAt), candle(1).T);
  const c = archive(3, [candle(0, '105')]);
  const d = archive(4, [candle(0, '110')]);
  assert.throws(() => mergeArchives([c, d]), /conflicting timestamps/);
  assert.deepEqual(mergeArchives([d, c], { onConflict: 'latest' }).archive.rows, [candle(0, '110')]);
  assert.deepEqual(mergeArchives([d, c], { onConflict: 'oldest' }).archive.rows, [candle(0, '105')]);
  assert.throws(() => mergeArchives([c, { ...d, network: 'testnet' }]), /same kind/);
  assert.throws(() => mergeArchives([c, { ...d, interval: '4h' }]), /same kind/);
});

test('merge and diff support funding archives', () => {
  const row: FundingHistory = { coin: 'BTC', fundingRate: '0.0001', premium: '0.0002', time: START };
  const a: FundingArchive = { schemaVersion: 1, kind: 'funding', network: 'mainnet', coin: 'BTC',
    updatedAt: new Date(START + 3 * HOUR).toISOString(), rows: [row] };
  const b: FundingArchive = { ...a, rows: [row, { ...row, time: START + HOUR }] };
  assert.equal(mergeArchives([a, b]).archive.rows.length, 2);
  assert.equal(diffArchives(a, b).summary.added, 1);
});

test('merge and diff CLI preview, write and protect source files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-merge-'));
  try {
    const a = join(dir, 'a.archive.json');
    const b = join(dir, 'b.archive.json');
    const out = join(dir, 'merged.archive.json');
    const original = JSON.stringify(archive(3, [candle(0), candle(1)]));
    writeFileSync(a, original);
    writeFileSync(b, JSON.stringify(archive(5, [candle(1), candle(2)])));
    const run = (...args: string[]) => spawnSync(process.execPath, [resolve('dist/src/cli.js'), ...args], { encoding: 'utf8' });
    assert.equal(run('merge', a, b).status, 0);
    assert.equal(existsSync(out), false);
    assert.equal(run('merge', a, b, '--out', out).status, 0);
    assert.equal(readArchive(out).rows.length, 3);
    assert.notEqual(run('merge', a, b, '--out', out).status, 0);
    assert.equal(run('merge', a, b, '--out', out, '--overwrite').status, 0);
    assert.notEqual(run('merge', a, b, '--out', a, '--overwrite').status, 0);
    assert.equal(readFileSync(a, 'utf8'), original);
    assert.equal(run('diff', a, b, '--exit-code').status, 1);
    assert.equal(run('diff', a, a, '--exit-code').status, 0);
    assert.match(run('diff', a, b, '--format', 'csv').stdout, /added/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
