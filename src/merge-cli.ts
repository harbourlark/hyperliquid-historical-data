import { existsSync, lstatSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { readArchive, writeFileAtomic } from './archive.js';
import { csvEscape, toJsonl } from './utils.js';
import { diffArchives, mergeArchives, type ArchiveDiffResult } from './merge.js';

function diffCsv(result: ArchiveDiffResult): string {
  const lines = ['time,type,field,before,after'];
  for (const change of result.changes) {
    if (change.type === 'changed') {
      for (const field of change.fields) {
        lines.push([change.time, change.type, field.field, String(field.before ?? ''), String(field.after ?? '')]
          .map(csvEscape).join(','));
      }
    } else {
      lines.push([change.time, change.type, '', change.before ? JSON.stringify(change.before) : '',
        change.after ? JSON.stringify(change.after) : ''].map(csvEscape).join(','));
    }
  }
  return lines.join('\n') + '\n';
}

export const MERGE_HELP = [
  'Compare and merge archives:',
  '  diff <before> <after>  Show added, removed and changed rows between two saved archives',
  '                         --format json|jsonl|csv (default: json), --summary, --exit-code, --out <path>',
  '  merge <archive...>     Merge candle or funding archives of the same series offline',
  '                         --on-conflict error|latest|oldest (default: error), --include-open',
  '                         --out <path>, --overwrite; without --out, print a preview',
  '',
].join('\n');

export function runMergeCli(command: 'diff' | 'merge', flags: Map<string, string | boolean>, files: readonly string[]): void {
  const allowed = command === 'diff'
    ? ['format', 'summary', 'exit-code', 'out']
    : ['on-conflict', 'include-open', 'out', 'overwrite'];
  const booleans = ['summary', 'exit-code', 'include-open', 'overwrite'];
  for (const [key, value] of flags) {
    if (!allowed.includes(key)) throw new Error('Unknown flag --' + key + ' for ' + command + '.');
    if (booleans.includes(key)) {
      if (value !== true) throw new Error('--' + key + ' does not take a value. Put archive paths before this flag.');
    } else if (typeof value !== 'string' || value.trim() === '') {
      throw new Error('Flag --' + key + ' requires a value.');
    }
  }
  const get = (key: string): string | undefined => {
    const value = flags.get(key);
    return typeof value === 'string' ? value : undefined;
  };
  const out = get('out');
  if (out) {
    for (const file of files) {
      let same = resolve(out) === resolve(file);
      if (existsSync(out)) {
        const a = statSync(out);
        const b = statSync(file);
        same ||= a.dev === b.dev && a.ino === b.ino;
      }
      if (same) throw new Error(command + ' output must not overwrite a source archive.');
    }
  }

  if (command === 'diff') {
    if (files.length !== 2) throw new Error('Usage: hl-data diff <before> <after>');
    const format = get('format') ?? 'json';
    if (!['json', 'jsonl', 'csv'].includes(format)) throw new Error('--format must be json, jsonl or csv.');
    const result = diffArchives(readArchive(files[0]!), readArchive(files[1]!));
    let output: string;
    if (flags.has('summary')) {
      if (format !== 'json') throw new Error('--summary requires --format json.');
      output = JSON.stringify({
        kind: result.kind, network: result.network, coin: result.coin,
        interval: result.interval, identical: result.identical, summary: result.summary,
      }, null, 2) + '\n';
    } else {
      output = format === 'json' ? JSON.stringify(result, null, 2) + '\n'
        : format === 'jsonl' ? toJsonl(result.changes) : diffCsv(result);
    }
    if (out) {
      writeFileAtomic(out, output);
      console.error('Wrote ' + result.changes.length + ' changes to ' + out + '.');
    } else process.stdout.write(output);
    if (flags.has('exit-code') && !result.identical) process.exitCode = 1;
    return;
  }

  const policy = get('on-conflict') ?? 'error';
  if (policy !== 'error' && policy !== 'latest' && policy !== 'oldest') {
    throw new Error('--on-conflict must be error, latest or oldest.');
  }
  if (flags.has('overwrite') && !out) throw new Error('--overwrite requires --out.');
  const result = mergeArchives(files.map(readArchive), {
    onConflict: policy,
    includeOpen: flags.has('include-open'),
  });
  if (out) {
    let exists = false;
    try { lstatSync(out); exists = true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (exists && !flags.has('overwrite')) throw new Error('Output file already exists: ' + out + '. Use --overwrite to replace it.');
    writeFileAtomic(out, JSON.stringify(result.archive, null, 2) + '\n');
  }
  console.log(JSON.stringify({
    mode: out ? 'written' : 'preview',
    out: out ?? null,
    kind: result.archive.kind,
    network: result.archive.network,
    coin: result.archive.coin,
    summary: result.summary,
    conflicts: result.conflicts,
    gaps: result.gaps,
  }, null, 2));
}
