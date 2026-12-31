import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';

let sqlite: typeof import('node:sqlite') | undefined;
try {
  sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
} catch {
  sqlite = undefined;
}
const skip = sqlite ? false : 'Built-in SQLite is unavailable in this Node.js version';
import type { CandleArchive, FundingArchive } from '../src/archive.js';
import { importArchivesToSqlite, listSqliteSeries, querySqlite } from '../src/sqlite.js';

const START = Date.UTC(2026, 10, 1);

function candles(): CandleArchive {
  return {
    schemaVersion: 1, network: 'mainnet', coin: 'BTC', kind: 'candles', interval: '1h',
    updatedAt: new Date(START + 7200000).toISOString(),
    rows: [0, 1].map(i => ({
      t: START + i * 3600000, T: START + (i + 1) * 3600000 - 1,
      s: 'BTC', i: '1h', o: '10.00', h: '12', l: '9', c: '11', v: '2', n: 1,
    })),
  };
}

const funding: FundingArchive = {
  schemaVersion: 1, network: 'mainnet', coin: 'BTC', kind: 'funding',
  updatedAt: new Date(START).toISOString(),
  rows: [{ coin: 'BTC', time: START, fundingRate: '-0.0001', premium: '0' }],
};

test('SQLite imports, updates and separates networks transactionally', { skip }, t => {
  const root = mkdtempSync(join(tmpdir(), 'hl-sqlite-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = join(root, 'market.sqlite');
  const c = candles();
  const first = importArchivesToSqlite(db, [c, funding, { ...c, network: 'testnet' }]);
  assert.equal(first.candlesInserted, 4);
  assert.equal(first.fundingInserted, 1);
  const second = importArchivesToSqlite(db, [c, funding]);
  assert.equal(second.candlesUnchanged, 2);
  assert.equal(second.fundingUnchanged, 1);

  const changed = candles();
  changed.rows[1]!.c = '12';
  const third = importArchivesToSqlite(db, [changed]);
  assert.equal(third.candlesUpdated, 1);
  assert.equal(listSqliteSeries(db).length, 3);
  const rows = querySqlite(db, 'SELECT open, close FROM candles WHERE network=? ORDER BY open_time', ['mainnet']).rows;
  assert.deepEqual(rows, [{ open: '10.00', close: '11' }, { open: '10.00', close: '12' }]);
  assert.equal(querySqlite(db, 'SELECT SUM(close) AS total FROM candle_values').rows[0]!.total, 45);
  assert.equal(querySqlite(db, 'SELECT * FROM candles', [], 1).truncated, true);

  const invalid = candles();
  invalid.rows[0]!.c = '10';
  invalid.rows[1]!.n = NaN;
  // SQLite rejects null values in the non-null trades column.
  (invalid.rows[1] as unknown as { n: null }).n = null;
  assert.throws(() => importArchivesToSqlite(db, [invalid]));
  assert.equal(querySqlite(db, "SELECT close FROM candles WHERE network='mainnet' ORDER BY open_time").rows[0]!.close, '11');

  assert.throws(() => querySqlite(db, 'DELETE FROM candles'), /read-only/);
  assert.throws(() => querySqlite(db, 'WITH x AS (SELECT 1) DELETE FROM candles'));
  assert.throws(() => querySqlite(join(root, 'missing.sqlite'), 'SELECT 1'), /does not exist/);

  const other = join(root, 'other.sqlite');
  const o: DatabaseSyncType = new sqlite!.DatabaseSync(other);
  o.exec('CREATE TABLE keep (value TEXT);');
  o.close();
  assert.throws(() => importArchivesToSqlite(other, [c]), /not created by hl-data/);
});

test('SQLite CLI imports directories, previews and exports queries', { skip }, t => {
  const root = mkdtempSync(join(tmpdir(), 'hl-sqlite-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = join(root, 'market.sqlite');
  writeFileSync(join(root, 'a.archive.json'), JSON.stringify(candles()));
  writeFileSync(join(root, 'b.archive.json'), JSON.stringify(funding));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [resolve('dist/src/cli.js'), 'sqlite', ...args], { encoding: 'utf8' });
  const dry = run('import', root, '--db', db, '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(existsSync(db), false);
  assert.equal(JSON.parse(dry.stdout).archives.length, 2);
  const imported = run('import', root, '--db', db);
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(JSON.parse(imported.stdout).candlesInserted, 2);
  const list = run('list', '--db', db, '--format', 'csv');
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /funding/);
  const query = run('query', '--db', db, '--sql', 'SELECT funding_rate FROM funding', '--format', 'csv');
  assert.equal(query.status, 0, query.stderr);
  assert.equal(query.stdout.trim(), 'funding_rate' + String.fromCharCode(10) + '-0.0001');
  assert.equal(run('query', '--db', db, '--sql', 'SELECT 1', '--params', '{}').status, 1);
});
