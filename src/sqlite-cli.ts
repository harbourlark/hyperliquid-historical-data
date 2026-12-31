import { readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readArchive, type HistoricalArchive } from './archive.js';
import { importArchivesToSqlite, listSqliteSeries, querySqlite, type SqliteRow } from './sqlite.js';
import { toJsonl } from './utils.js';

export const SQLITE_HELP = [
  'SQLite flags (offline, Node.js 22.13 or later):',
  '  sqlite import <archive-or-directory...> --db <path> [--dry-run]',
  '  sqlite list --db <path> [--format json|jsonl|csv]',
  '  sqlite query --db <path> --sql <select> [--params <json-array>] [--limit <n>] [--format json|jsonl|csv]',
  '',
].join('\n');

function encode(rows: SqliteRow[], format: string): string {
  if (format === 'json') return JSON.stringify(rows, null, 2) + '\n';
  if (format === 'jsonl') return toJsonl(rows);
  if (!rows.length) return '';
  const keys = Object.keys(rows[0]!);
  const cell = (v: unknown): string => {
    if (v === null || v === undefined) return '';
    let text = String(v);
    if (typeof v === 'string' && /^[=+@-]/.test(text) && !/^-[0-9]+(?:\.[0-9]+)?$/.test(text)) text = "'" + text;
    return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
  };
  return [keys, ...rows.map(row => keys.map(key => row[key]))]
    .map(row => row.map(cell).join(','))
    .join('\n') + '\n';
}

export function runSqliteCli(flags: Map<string, string | boolean>, positionals: readonly string[]): void {
  const [action, ...inputs] = positionals;
  if (action !== 'import' && action !== 'list' && action !== 'query') {
    throw new Error('Use sqlite import, sqlite list or sqlite query.');
  }
  const allowed = action === 'import' ? ['db', 'dry-run']
    : action === 'list' ? ['db', 'format'] : ['db', 'sql', 'params', 'limit', 'format'];
  for (const [key, value] of flags) {
    if (!allowed.includes(key)) throw new Error('Unknown flag --' + key + ' for sqlite ' + action + '.');
    if (key === 'dry-run') {
      if (value !== true) throw new Error('--dry-run does not take a value. Put archive paths before this flag.');
    } else if (typeof value !== 'string' || !value.trim()) {
      throw new Error('Flag --' + key + ' requires a value.');
    }
  }
  const get = (key: string): string | undefined => {
    const value = flags.get(key);
    return typeof value === 'string' ? value : undefined;
  };
  const db = get('db');
  if (!db) throw new Error('--db is required.');

  if (action === 'import') {
    if (!inputs.length) throw new Error('Provide at least one archive file or directory.');
    const files: string[] = [];
    for (const input of inputs) {
      if (statSync(input).isDirectory()) {
        const entries = readdirSync(input, { withFileTypes: true })
          .filter(e => e.isFile() && e.name.endsWith('.archive.json'))
          .map(e => join(input, e.name)).sort();
        files.push(...entries);
      } else files.push(input);
    }
    const unique = [...new Set(files.map(f => resolve(f)))];
    if (!unique.length) throw new Error('No archives found.');
    const archives: HistoricalArchive[] = unique.map(readArchive);
    if (flags.has('dry-run')) {
      process.stdout.write(JSON.stringify({
        mode: 'dry-run',
        database: resolve(db),
        archives: archives.map((a, i) => ({
          file: unique[i], kind: a.kind, network: a.network, coin: a.coin,
          interval: a.kind === 'candles' ? a.interval : null, rows: a.rows.length,
        })),
      }, null, 2) + '\n');
      return;
    }
    process.stdout.write(JSON.stringify(importArchivesToSqlite(db, archives), null, 2) + '\n');
    return;
  }

  if (inputs.length) throw new Error('Unexpected arguments for sqlite ' + action + '.');
  const format = get('format') ?? 'json';
  if (!['json', 'jsonl', 'csv'].includes(format)) throw new Error('--format must be json, jsonl or csv.');
  if (action === 'list') {
    process.stdout.write(encode(listSqliteSeries(db), format));
    return;
  }
  const sql = get('sql');
  if (!sql) throw new Error('--sql is required.');
  const limitRaw = get('limit') ?? '1000';
  if (!/^[0-9]+$/.test(limitRaw)) throw new Error('--limit must be an integer between 1 and 100000.');
  let params: unknown = [];
  try {
    params = JSON.parse(get('params') ?? '[]');
  } catch {
    throw new Error('--params must be a JSON array.');
  }
  if (!Array.isArray(params) || params.some(p => p !== null && typeof p !== 'string' && (typeof p !== 'number' || !Number.isFinite(p)))) {
    throw new Error('--params must be a JSON array of strings, numbers or null.');
  }
  const result = querySqlite(db, sql, params as (string | number | null)[], Number(limitRaw));
  process.stdout.write(encode(result.rows, format));
  if (result.truncated) console.error('Query output limited to ' + limitRaw + ' rows. Increase --limit or narrow the query.');
}
