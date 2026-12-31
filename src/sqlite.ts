import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { HistoricalArchive } from './archive.js';

const APPLICATION_ID = 1212761156;

function loadSqlite(): typeof import('node:sqlite') {
  try {
    return createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  } catch {
    throw new Error('SQLite support requires Node.js 22.13 or later with the built-in node:sqlite module.');
  }
}

function openDatabase(file: string, write: boolean): { db: DatabaseSync; created: boolean } {
  const path = resolve(file);
  const existed = existsSync(path);
  if (!existed && !write) throw new Error('SQLite database does not exist: ' + file);
  const { DatabaseSync: Database } = loadSqlite();
  if (write) mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { readOnly: !write });
  try {
    if (existed) {
      const id = db.prepare('PRAGMA application_id').get()?.application_id;
      if (id !== APPLICATION_ID) {
        throw new Error('Refusing to use a SQLite database that was not created by hl-data: ' + file);
      }
    }
    db.exec('PRAGMA busy_timeout = 5000;');
    return { db, created: !existed };
  } catch (error) {
    db.close();
    throw error;
  }
}

export interface SqliteImportResult {
  database: string;
  archives: number;
  candlesInserted: number;
  candlesUpdated: number;
  candlesUnchanged: number;
  fundingInserted: number;
  fundingUpdated: number;
  fundingUnchanged: number;
}

function setup(db: DatabaseSync): void {
  db.exec([
    'PRAGMA application_id = ' + APPLICATION_ID + ';',
    'PRAGMA user_version = 1;',
    'CREATE TABLE candles (',
    ' network TEXT NOT NULL, coin TEXT NOT NULL, interval TEXT NOT NULL,',
    ' open_time INTEGER NOT NULL, close_time INTEGER NOT NULL,',
    ' open TEXT NOT NULL, high TEXT NOT NULL, low TEXT NOT NULL, close TEXT NOT NULL,',
    ' volume TEXT NOT NULL, trades INTEGER NOT NULL,',
    ' PRIMARY KEY (network, coin, interval, open_time)',
    ') WITHOUT ROWID;',
    'CREATE TABLE funding (',
    ' network TEXT NOT NULL, coin TEXT NOT NULL, time INTEGER NOT NULL,',
    ' funding_rate TEXT NOT NULL, premium TEXT NOT NULL,',
    ' PRIMARY KEY (network, coin, time)',
    ') WITHOUT ROWID;',
    'CREATE VIEW candle_values AS SELECT network, coin, interval, open_time, close_time,',
    " strftime('%Y-%m-%dT%H:%M:%fZ', open_time / 1000.0, 'unixepoch') AS open_time_utc,",
    ' CAST(open AS REAL) AS open, CAST(high AS REAL) AS high, CAST(low AS REAL) AS low,',
    ' CAST(close AS REAL) AS close, CAST(volume AS REAL) AS volume, trades FROM candles;',
    'CREATE VIEW funding_values AS SELECT network, coin, time,',
    " strftime('%Y-%m-%dT%H:%M:%fZ', time / 1000.0, 'unixepoch') AS time_utc,",
    ' CAST(funding_rate AS REAL) AS funding_rate, CAST(premium AS REAL) AS premium FROM funding;',
  ].join('\n'));
}

/** Import candle and funding archives in one transaction. Existing unrelated rows are retained. */
export function importArchivesToSqlite(file: string, archives: readonly HistoricalArchive[]): SqliteImportResult {
  if (!archives.length) throw new Error('No archives to import.');
  const { db } = openDatabase(file, true);
  const result: SqliteImportResult = {
    database: resolve(file), archives: archives.length,
    candlesInserted: 0, candlesUpdated: 0, candlesUnchanged: 0,
    fundingInserted: 0, fundingUpdated: 0, fundingUnchanged: 0,
  };
  try {
    db.exec('BEGIN IMMEDIATE;');
    try {
      const id = db.prepare('PRAGMA application_id').get()?.application_id;
      if (id !== APPLICATION_ID) setup(db);
      const getCandle = db.prepare('SELECT close_time, open, high, low, close, volume, trades FROM candles WHERE network=? AND coin=? AND interval=? AND open_time=?');
      const putCandle = db.prepare([
        'INSERT INTO candles (network,coin,interval,open_time,close_time,open,high,low,close,volume,trades)',
        'VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        'ON CONFLICT(network,coin,interval,open_time) DO UPDATE SET',
        'close_time=excluded.close_time,open=excluded.open,high=excluded.high,low=excluded.low,',
        'close=excluded.close,volume=excluded.volume,trades=excluded.trades',
      ].join(' '));
      const getFunding = db.prepare('SELECT funding_rate, premium FROM funding WHERE network=? AND coin=? AND time=?');
      const putFunding = db.prepare([
        'INSERT INTO funding (network,coin,time,funding_rate,premium) VALUES (?,?,?,?,?)',
        'ON CONFLICT(network,coin,time) DO UPDATE SET funding_rate=excluded.funding_rate,premium=excluded.premium',
      ].join(' '));

      for (const archive of archives) {
        if (archive.kind === 'candles') {
          for (const c of archive.rows) {
            const old = getCandle.get(archive.network, archive.coin, archive.interval, c.t);
            const values = [c.T, c.o, c.h, c.l, c.c, c.v, c.n];
            if (old && JSON.stringify(Object.values(old)) === JSON.stringify(values)) {
              result.candlesUnchanged++;
              continue;
            }
            putCandle.run(archive.network, archive.coin, archive.interval, c.t, ...values);
            if (old) result.candlesUpdated++;
            else result.candlesInserted++;
          }
        } else {
          for (const f of archive.rows) {
            const old = getFunding.get(archive.network, archive.coin, f.time);
            if (old && old.funding_rate === f.fundingRate && old.premium === f.premium) {
              result.fundingUnchanged++;
              continue;
            }
            putFunding.run(archive.network, archive.coin, f.time, f.fundingRate, f.premium);
            if (old) result.fundingUpdated++;
            else result.fundingInserted++;
          }
        }
      }
      db.exec('COMMIT;');
    } catch (error) {
      db.exec('ROLLBACK;');
      throw error;
    }
  } finally {
    db.close();
  }
  return result;
}

export type SqliteRow = Record<string, unknown>;

/** List the candle and funding series stored in a database. */
export function listSqliteSeries(file: string): SqliteRow[] {
  return querySqlite(file, [
    "SELECT 'candles' AS kind, network, coin, interval, COUNT(*) AS rows,",
    'MIN(open_time) AS first_time, MAX(open_time) AS last_time FROM candles GROUP BY network,coin,interval',
    'UNION ALL',
    "SELECT 'funding' AS kind, network, coin, NULL AS interval, COUNT(*) AS rows,",
    'MIN(time) AS first_time, MAX(time) AS last_time FROM funding GROUP BY network,coin',
    'ORDER BY 1,2,3,4',
  ].join(' '), [], 100000).rows;
}

/** Run one read-only SELECT or WITH query with positional parameters. */
export function querySqlite(
  file: string,
  sql: string,
  params: readonly SQLInputValue[] = [],
  limit = 1000,
): { rows: SqliteRow[]; truncated: boolean } {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100000) {
    throw new Error('Query limit must be an integer between 1 and 100000.');
  }
  if (!/^\s*(SELECT|WITH)\b/i.test(sql)) {
    throw new Error('Only read-only SELECT or WITH queries are supported.');
  }
  const { db } = openDatabase(file, false);
  try {
    db.exec('PRAGMA query_only = ON;');
    const statement = db.prepare(sql);
    const rows: SqliteRow[] = [];
    for (const row of statement.iterate(...params)) {
      if (rows.length >= limit) return { rows, truncated: true };
      const output: SqliteRow = {};
      for (const [key, value] of Object.entries(row)) {
        output[key] = value instanceof Uint8Array ? Buffer.from(value).toString('hex') : value;
      }
      rows.push(output);
    }
    return { rows, truncated: false };
  } finally {
    db.close();
  }
}
