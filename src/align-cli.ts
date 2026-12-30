import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { alignCandleArchives, alignedToCsv, type AlignOptions } from './align.js';
import { readArchive, writeFileAtomic } from './archive.js';
import { isSupportedInterval, parseTimestampMs, toJsonl } from './utils.js';

type Flags = Map<string, string | boolean>;

export const ALIGN_HELP = [
  'Align flags:',
  '  align <archive...>     Combine saved candle archives offline into one column per market',
  '                         --join inner|outer (default: inner), --field close|open|high|low|volume',
  '                         --resample <interval>, --from, --to, --include-open',
  '                         --format csv|json|jsonl (default: csv), --out <path>',
  '',
].join('\n');

function fieldOf(value: string): value is NonNullable<AlignOptions['field']> {
  return ['close', 'open', 'high', 'low', 'volume'].includes(value);
}

export function runAlignCli(flags: Flags, files: readonly string[]): void {
  const allowed = ['join', 'field', 'resample', 'from', 'to', 'format', 'out', 'include-open'];
  for (const [key, value] of flags) {
    if (!allowed.includes(key)) throw new Error('Unknown flag --' + key + ' for align.');
    if (key === 'include-open') {
      if (value !== true) throw new Error('--include-open does not take a value. Put archive paths before this flag.');
    } else if (typeof value !== 'string' || value.trim() === '') {
      throw new Error('Flag --' + key + ' requires a value.');
    }
  }
  const get = (key: string): string | undefined => {
    const value = flags.get(key);
    return typeof value === 'string' ? value : undefined;
  };

  const join = get('join') ?? 'inner';
  if (join !== 'inner' && join !== 'outer') throw new Error('--join must be inner or outer.');
  const field = get('field') ?? 'close';
  if (!fieldOf(field)) throw new Error('--field must be close, open, high, low or volume.');
  const format = get('format') ?? 'csv';
  if (format !== 'csv' && format !== 'json' && format !== 'jsonl') {
    throw new Error('--format must be csv, json or jsonl.');
  }
  const options: AlignOptions = { join, field, includeOpen: flags.has('include-open') };
  const resample = get('resample');
  if (resample !== undefined) {
    if (!isSupportedInterval(resample)) throw new Error('Unsupported --resample "' + resample + '".');
    options.resample = resample;
  }
  const from = get('from');
  const to = get('to');
  if (from !== undefined) options.from = parseTimestampMs(from);
  if (to !== undefined) options.to = parseTimestampMs(to);

  const result = alignCandleArchives(files.map(readArchive), options);
  const output = format === 'json'
    ? JSON.stringify(result, null, 2) + '\n'
    : format === 'jsonl' ? toJsonl(result.rows) : alignedToCsv(result);

  const out = get('out');
  if (out) {
    for (const file of files) {
      let same = resolve(out) === resolve(file);
      if (existsSync(out)) {
        const a = statSync(out);
        const b = statSync(file);
        same ||= a.dev === b.dev && a.ino === b.ino;
      }
      if (same) throw new Error('Align output must not overwrite a source archive.');
    }
    writeFileAtomic(out, output);
    console.error('Aligned ' + result.rows.length + ' rows from ' + files.length + ' archives to ' + out + '.');
  } else {
    process.stdout.write(output);
  }
}
