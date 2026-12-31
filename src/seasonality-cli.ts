import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { readArchive, writeFileAtomic } from './archive.js';
import { analyseSeasonality, seasonalityToCsv, type SeasonalityGroup } from './seasonality.js';
import { parseTimestampMs, toJsonl } from './utils.js';

export const SEASONALITY_HELP = [
  'Seasonality flags:',
  '  seasonality <archive>  Summarise a saved candle archive offline by UTC hour, weekday or month',
  '                         --by hour|weekday|month (default: hour), --from, --to, --include-open',
  '                         --format csv|json|jsonl (default: csv), --out <path>',
  '',
].join('\n');

export function runSeasonalityCli(flags: Map<string, string | boolean>, files: readonly string[]): void {
  const allowed = ['by', 'from', 'to', 'format', 'out', 'include-open'];
  for (const [key, value] of flags) {
    if (!allowed.includes(key)) throw new Error('Unknown flag --' + key + ' for seasonality.');
    if (key === 'include-open') {
      if (value !== true) throw new Error('--include-open does not take a value. Put the archive path before this flag.');
    } else if (typeof value !== 'string' || value.trim() === '') {
      throw new Error('Flag --' + key + ' requires a value.');
    }
  }
  if (files.length !== 1) throw new Error('seasonality requires exactly one candle archive.');
  const get = (key: string): string | undefined => {
    const value = flags.get(key);
    return typeof value === 'string' ? value : undefined;
  };
  const by = get('by') ?? 'hour';
  if (!['hour', 'weekday', 'month'].includes(by)) throw new Error('--by must be hour, weekday or month.');
  const format = get('format') ?? 'csv';
  if (!['csv', 'json', 'jsonl'].includes(format)) throw new Error('--format must be csv, json or jsonl.');
  const file = files[0]!;
  const from = get('from');
  const to = get('to');
  const result = analyseSeasonality(readArchive(file), {
    by: by as SeasonalityGroup,
    from: from === undefined ? undefined : parseTimestampMs(from),
    to: to === undefined ? undefined : parseTimestampMs(to),
    includeOpen: flags.has('include-open'),
  });
  const output = format === 'json'
    ? JSON.stringify(result, null, 2) + '\n'
    : format === 'jsonl' ? toJsonl(result.rows) : seasonalityToCsv(result);
  const out = get('out');
  if (out) {
    let same = resolve(out) === resolve(file);
    if (existsSync(out)) {
      const a = statSync(out);
      const b = statSync(file);
      same ||= a.dev === b.dev && a.ino === b.ino;
    }
    if (same) throw new Error('Seasonality output must not overwrite a source archive.');
    writeFileAtomic(out, output);
    console.error('Wrote ' + result.rows.length + ' seasonality rows to ' + out + '.');
  } else {
    process.stdout.write(output);
  }
}
