import type { Candle, FundingHistory } from '@siebly/hyperliquid-api';
import type { HistoricalArchive } from './archive.js';
import { detectCandleGaps, detectFundingGaps, type GapReport } from './quality.js';

export type ArchiveRow = Candle | FundingHistory;
export type MergeConflictPolicy = 'error' | 'latest' | 'oldest';

interface Entry {
  row: ArchiveRow;
  time: number;
  snapshot: number;
  source: number;
  open: boolean;
}

export interface ArchiveFieldChange {
  field: string;
  before: unknown;
  after: unknown;
}
export interface ArchiveDiffChange {
  time: string;
  type: 'added' | 'removed' | 'changed';
  fields: ArchiveFieldChange[];
  before: ArchiveRow | null;
  after: ArchiveRow | null;
}
export interface ArchiveDiffResult {
  kind: HistoricalArchive['kind'];
  network: HistoricalArchive['network'];
  coin: string;
  interval: string | null;
  identical: boolean;
  summary: { added: number; removed: number; changed: number; unchanged: number };
  changes: ArchiveDiffChange[];
}
export interface MergeArchivesOptions {
  onConflict?: MergeConflictPolicy;
  includeOpen?: boolean;
}
export interface MergeArchivesResult {
  archive: HistoricalArchive;
  summary: {
    archives: number;
    inputRows: number;
    outputRows: number;
    duplicates: number;
    openCandlesExcluded: number;
    conflicts: number;
  };
  conflicts: { time: string; sources: number[] }[];
  gaps: GapReport;
}

function snapshotOf(archive: HistoricalArchive): number {
  const value = Date.parse(archive.updatedAt);
  if (!Number.isFinite(value)) throw new Error('Archive for ' + archive.coin + ' has an invalid updatedAt timestamp.');
  return value;
}

function compatible(a: HistoricalArchive, b: HistoricalArchive): void {
  if (a.kind !== b.kind || a.network !== b.network || a.coin !== b.coin
    || (a.kind === 'candles' && b.kind === 'candles' && a.interval !== b.interval)) {
    throw new Error('Archives must have the same kind, network, coin and candle interval.');
  }
}

function canonical(row: ArchiveRow): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(row).sort()) result[key] = (row as unknown as Record<string, unknown>)[key];
  return result;
}

function equalRows(a: ArchiveRow, b: ArchiveRow): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function entries(archive: HistoricalArchive, source: number): Map<number, Entry> {
  const snapshot = snapshotOf(archive);
  const map = new Map<number, Entry>();
  if (archive.kind === 'candles') {
    for (const row of archive.rows) map.set(row.t, { row, time: row.t, snapshot, source, open: row.T >= snapshot });
  } else {
    for (const row of archive.rows) map.set(row.time, { row, time: row.time, snapshot, source, open: false });
  }
  return map;
}

/** Compare two archives of the same series. The first archive is the baseline. */
export function diffArchives(before: HistoricalArchive, after: HistoricalArchive): ArchiveDiffResult {
  compatible(before, after);
  const a = entries(before, 1);
  const b = entries(after, 2);
  const times = [...new Set([...a.keys(), ...b.keys()])].sort((x, y) => x - y);
  const changes: ArchiveDiffChange[] = [];
  const summary = { added: 0, removed: 0, changed: 0, unchanged: 0 };
  for (const time of times) {
    const left = a.get(time)?.row ?? null;
    const right = b.get(time)?.row ?? null;
    const iso = new Date(time).toISOString();
    if (!left && right) {
      summary.added++;
      changes.push({ time: iso, type: 'added', fields: [], before: null, after: right });
    } else if (left && !right) {
      summary.removed++;
      changes.push({ time: iso, type: 'removed', fields: [], before: left, after: null });
    } else if (left && right) {
      const l = canonical(left);
      const r = canonical(right);
      const fields: ArchiveFieldChange[] = [];
      for (const field of [...new Set([...Object.keys(l), ...Object.keys(r)])].sort()) {
        if (JSON.stringify(l[field]) !== JSON.stringify(r[field])) {
          fields.push({ field, before: l[field] ?? null, after: r[field] ?? null });
        }
      }
      if (fields.length) {
        summary.changed++;
        changes.push({ time: iso, type: 'changed', fields, before: left, after: right });
      } else summary.unchanged++;
    }
  }
  return {
    kind: before.kind,
    network: before.network,
    coin: before.coin,
    interval: before.kind === 'candles' ? before.interval : null,
    identical: changes.length === 0,
    summary,
    changes,
  };
}

/** Combine saved archives of one series without changing the input archives. */
export function mergeArchives(
  archives: readonly HistoricalArchive[],
  options: MergeArchivesOptions = {},
): MergeArchivesResult {
  if (archives.length < 2) throw new Error('Specify at least two archives to merge.');
  const first = archives[0]!;
  const policy = options.onConflict ?? 'error';
  if (!['error', 'latest', 'oldest'].includes(policy)) throw new Error('Unknown conflict policy.');
  const grouped = new Map<number, Entry[]>();
  let latest = snapshotOf(first);
  for (const [index, archive] of archives.entries()) {
    compatible(first, archive);
    latest = Math.max(latest, snapshotOf(archive));
    for (const [time, entry] of entries(archive, index + 1)) {
      const group = grouped.get(time);
      if (group) group.push(entry);
      else grouped.set(time, [entry]);
    }
  }

  const selected: Entry[] = [];
  const conflicts: MergeArchivesResult['conflicts'] = [];
  let excluded = 0;
  for (const time of [...grouped.keys()].sort((a, b) => a - b)) {
    const group = grouped.get(time)!;
    const closed = group.filter((e) => !e.open);
    if (!closed.length && !options.includeOpen) {
      excluded++;
      continue;
    }
    const ordered = [...(closed.length ? closed : group)].sort((a, b) =>
      a.snapshot - b.snapshot || a.source - b.source);
    let chosen = ordered[ordered.length - 1]!;
    if (closed.length) {
      const head = ordered[0]!;
      if (ordered.some((e) => !equalRows(head.row, e.row))) {
        conflicts.push({ time: new Date(time).toISOString(), sources: ordered.map((e) => e.source).sort((a, b) => a - b) });
        if (policy === 'oldest') chosen = head;
      }
    }
    selected.push(chosen);
  }

  if (conflicts.length && policy === 'error') {
    const sample = conflicts.slice(0, 5).map((c) => c.time).join(', ');
    throw new Error('Found ' + conflicts.length + ' conflicting timestamps: ' + sample
      + '. Use diff to inspect the archives or select --on-conflict latest|oldest.');
  }

  // Keep retained open candles classified as open by readers of the merged archive.
  let updated = latest;
  for (const entry of selected) {
    if (entry.open) updated = Math.min(updated, (entry.row as Candle).T);
  }
  const meta = {
    schemaVersion: 1 as const,
    network: first.network,
    coin: first.coin,
    updatedAt: new Date(updated).toISOString(),
  };
  const archive: HistoricalArchive = first.kind === 'candles'
    ? { ...meta, kind: 'candles', interval: first.interval, rows: selected.map((e) => e.row as Candle) }
    : { ...meta, kind: 'funding', rows: selected.map((e) => e.row as FundingHistory) };
  const inputRows = archives.reduce((sum, a) => sum + a.rows.length, 0);
  const retainedInputRows = [...grouped.values()].reduce((sum, group) => {
    const hasClosed = group.some((e) => !e.open);
    return sum + group.filter((e) => hasClosed ? !e.open : Boolean(options.includeOpen)).length;
  }, 0);
  const gaps = archive.kind === 'candles'
    ? detectCandleGaps(archive.rows, archive.interval)
    : detectFundingGaps(archive.rows);

  return {
    archive,
    summary: {
      archives: archives.length,
      inputRows,
      outputRows: selected.length,
      duplicates: retainedInputRows - selected.length,
      openCandlesExcluded: excluded,
      conflicts: conflicts.length,
    },
    conflicts,
    gaps,
  };
}
