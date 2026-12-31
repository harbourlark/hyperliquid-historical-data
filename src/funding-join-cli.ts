import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { readArchive, writeFileAtomic } from './archive.js';
import { joinCandlesWithFunding, joinedFundingToCsv } from './funding-join.js';
import { isSupportedInterval, parseTimestampMs, toJsonl } from './utils.js';

export const FUNDING_JOIN_HELP = [
  'Combined candle and funding data:',
  '  join-funding <candles> <funding>  Join saved candle and funding archives offline',
  '                         --resample <interval>, --from, --to, --include-open, --require-complete',
  '                         --format csv|json|jsonl (default: csv), --out <path>',
  '',
].join('\n');

export function runFundingJoinCli(flags: Map<string, string | boolean>, files: readonly string[]): void {
  const allowed = ['resample', 'from', 'to', 'include-open', 'require-complete', 'format', 'out'];
  for (const [key, value] of flags) {
    if (!allowed.includes(key)) throw new Error('Unknown flag --' + key + ' for join-funding.');
    if (key === 'include-open' || key === 'require-complete') {
      if (value !== true) throw new Error('--' + key + ' does not take a value. Put the archive paths before this flag.');
    } else if (typeof value !== 'string' || value.trim() === '') {
      throw new Error('Flag --' + key + ' requires a value.');
    }
  }
  if (files.length !== 2) throw new Error('join-funding requires a candle archive followed by a funding archive.');
  const get = (key: string): string | undefined => {
    const value = flags.get(key);
    return typeof value === 'string' ? value : undefined;
  };
  const format = get('format') ?? 'csv';
  if (!['csv', 'json', 'jsonl'].includes(format)) throw new Error('--format must be csv, json or jsonl.');
  const resample = get('resample');
  if (resample !== undefined && !isSupportedInterval(resample)) throw new Error('Unsupported resample interval: ' + resample);
  const from = get('from');
  const to = get('to');
  const result = joinCandlesWithFunding(readArchive(files[0]!), readArchive(files[1]!), {
    resample: resample !== undefined && isSupportedInterval(resample) ? resample : undefined,
    from: from === undefined ? undefined : parseTimestampMs(from),
    to: to === undefined ? undefined : parseTimestampMs(to),
    includeOpen: flags.has('include-open'),
    requireComplete: flags.has('require-complete'),
  });
  const output = format === 'json'
    ? JSON.stringify(result, null, 2) + '\n'
    : format === 'jsonl' ? toJsonl(result.rows) : joinedFundingToCsv(result.rows);
  const out = get('out');
  if (out) {
    for (const file of files) {
      let same = resolve(out) === resolve(file);
      if (existsSync(out)) {
        const a = statSync(out);
        const b = statSync(file);
        same ||= a.dev === b.dev && a.ino === b.ino;
      }
      if (same) throw new Error('Joined output must not overwrite a source archive.');
    }
    writeFileAtomic(out, output);
    console.error('Wrote ' + result.rows.length + ' joined rows to ' + out + '.');
  } else {
    process.stdout.write(output);
  }
}
