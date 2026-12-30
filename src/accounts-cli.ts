import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { PortfolioPeriod } from '@siebly/hyperliquid-api';
import { fetchLedgerHistory, fetchPortfolioHistory, PORTFOLIO_PERIODS } from './accounts.js';
import { parseTimestampMs, resolveTimeRange } from './utils.js';
import { fetchWalletActivity, summariseWalletActivity, type WalletActivityCommand } from './wallet-activity.js';

type Flags = Map<string, string | boolean>;

export const ACCOUNTS_HELP = [
  'Account history commands:',
  '  portfolio --wallet <list>  Account value and PnL history for one or more public wallets',
  '                             --period day,week,month,allTime,perpDay,perpWeek,perpMonth,perpAllTime',
  '                             defaults to week; --summary prints one row per wallet and period',
  '                             optional --from and --to filter returned points',
  '  ledger --wallet <list>     Deposits, withdrawals, transfers, liquidations and vault events',
  '                             --from, --to, --days (default 7), --hours, --types, --tokens',
  '                             --min-amount, --max-pages (default 25), --summary',
  "  funding-payments --wallet <list>  Funding paid and received by public wallets",
  "  twaps --wallet <list>      TWAP order history (--status, --twap-id)",
  "  twap-fills --wallet <list> Individual TWAP fills (--twap-id)",
  "                             These three commands support --days, --hours, --from, --to,",
  "                             --coins, --max-pages, --summary and --daily",
  "  All account history commands support --format table|csv|json|jsonl, --limit, --testnet and --out.",
  '',
].join('\n');

export async function runAccountsCli(command: 'portfolio' | 'ledger' | WalletActivityCommand, flags: Flags): Promise<void> {
  const common = ['wallet', 'wallets', 'from', 'to', 'format', 'json', 'testnet', 'out', 'limit', 'summary'];
  const allowed = new Set([...common, ...(command === 'portfolio' ? ['period'] : ['days', 'hours', 'types', 'tokens', 'min-amount', 'max-pages'])]);
  const activity = command === 'funding-payments' || command === 'twaps' || command === 'twap-fills';
  if (activity) {
    for (const key of ['types', 'tokens', 'min-amount']) allowed.delete(key);
    for (const key of ['days', 'hours', 'coins', 'max-pages', 'daily']) allowed.add(key);
    if (command !== 'funding-payments') allowed.add('twap-id');
    if (command === 'twaps') allowed.add('status');
  }
  for (const key of flags.keys()) if (!allowed.has(key)) throw new Error('Unsupported flag for ' + command + ': --' + key);

  const str = (key: string): string | undefined => {
    const v = flags.get(key);
    if (v === undefined) return undefined;
    if (typeof v !== 'string' || !v.trim()) throw new Error('--' + key + ' requires a value.');
    return v.trim();
  };
  const bool = (key: string): boolean => {
    const v = flags.get(key);
    if (v === undefined || v === false || v === 'false' || v === '0') return false;
    if (v === true || v === 'true' || v === '1') return true;
    throw new Error('--' + key + ' does not take a value.');
  };
  const split = (raw: string | undefined, key: string): string[] | undefined => {
    if (raw === undefined) return undefined;
    const values = raw.split(',').map((s) => s.trim());
    if (values.some((s) => !s)) throw new Error('--' + key + ' contains an empty item.');
    return [...new Set(values)];
  };
  const number = (key: string, min: number, integer = false): number | undefined => {
    const raw = str(key);
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min || (integer && !Number.isSafeInteger(n))) {
      throw new Error('--' + key + ' must be ' + (integer ? 'an integer' : 'a number') + ' of at least ' + min + '.');
    }
    return n;
  };

  if (flags.has('wallet') && flags.has('wallets')) throw new Error('Use either --wallet or --wallets, not both.');
  const wallets = split(str('wallet') ?? str('wallets'), 'wallet');
  if (!wallets) throw new Error('Set --wallet to a public 0x... address or a comma-separated list.');
  const format = bool('json') ? 'json' : str('format') ?? 'table';
  if (!['table', 'csv', 'json', 'jsonl'].includes(format)) throw new Error('Unsupported --format. Choose table, csv, json or jsonl.');
  const limit = number('limit', 1, true) ?? 20;
  const summary = bool('summary');
  const testnet = bool('testnet');
  const out = str('out');
  if (out && existsSync(out)) throw new Error('Output file already exists: ' + out);

  let rows: object[];
  if (activity) {
    const from = str('from');
    const days = number('days', 0.001);
    const hours = number('hours', 0.001);
    if ([from, days, hours].filter((v) => v !== undefined).length > 1) throw new Error('Use only one of --from, --days or --hours.');
    const to = str('to');
    const range = resolveTimeRange({
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(days !== undefined ? { days } : {}),
      ...(hours !== undefined ? { hours } : {}),
    });
    const coins = split(str('coins'), 'coins');
    const statuses = split(str('status'), 'status');
    const twapId = number('twap-id', 0, true);
    const maxPages = number('max-pages', 1, true);
    const daily = bool('daily');
    const result = await fetchWalletActivity({
      command: command as WalletActivityCommand,
      wallets,
      testnet,
      ...range,
      ...(coins ? { coins } : {}),
      ...(statuses ? { statuses } : {}),
      ...(twapId !== undefined ? { twapId } : {}),
      ...(maxPages !== undefined ? { maxPages } : {}),
    });
    if (!result.complete) {
      console.error('Warning: wallet history pagination reached --max-pages. The output is incomplete; narrow the time range or increase --max-pages.');
      process.exitCode = 1;
    }
    rows = summary || daily ? summariseWalletActivity(result.rows, daily) : result.rows;
  } else if (command === 'portfolio') {
    const requested = split(str('period'), 'period') ?? ['week'];
    const periods: PortfolioPeriod[] = (requested.includes('all') ? [...PORTFOLIO_PERIODS] : requested).map((p) => {
      const found = PORTFOLIO_PERIODS.find((x) => x === p);
      if (!found) throw new Error('Unsupported --period. Choose all or: ' + PORTFOLIO_PERIODS.join(', ') + '.');
      return found;
    });
    if (requested.includes('all') && requested.length > 1) throw new Error('Use --period all by itself.');
    const from = str('from');
    const to = str('to');
    const series = await fetchPortfolioHistory({
      wallets,
      periods,
      testnet,
      ...(from ? { startTime: parseTimestampMs(from) } : {}),
      ...(to ? { endTime: parseTimestampMs(to) } : {}),
    });
    rows = summary ? series.map(({ points, ...s }) => ({ ...s, samples: points.length })) : series.flatMap((s) => s.points);
  } else {
    const from = str('from');
    const to = str('to');
    const days = number('days', 0.001);
    const hours = number('hours', 0.001);
    if ([from, days, hours].filter((v) => v !== undefined).length > 1) throw new Error('Use only one of --from, --days or --hours.');
    const range = resolveTimeRange({
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(days !== undefined ? { days } : {}),
      ...(hours !== undefined ? { hours } : {}),
    });
    const types = split(str('types'), 'types');
    const tokens = split(str('tokens'), 'tokens');
    const minAmount = number('min-amount', 0);
    const maxPages = number('max-pages', 1, true);
    const result = await fetchLedgerHistory({
      wallets,
      testnet,
      ...range,
      ...(types ? { types } : {}),
      ...(tokens ? { tokens } : {}),
      ...(minAmount !== undefined ? { minAmount } : {}),
      ...(maxPages !== undefined ? { maxPages } : {}),
    });
    if (!result.complete) {
      console.error('Warning: ledger pagination reached --max-pages. The output is incomplete; narrow the time range or increase --max-pages.');
      process.exitCode = 1;
    }
    rows = summary ? result.summary : result.rows;
  }

  const records = rows.map((row) => {
    const r = { ...(row as Record<string, unknown>) };
    if (typeof r.time === 'number') r.time = new Date(r.time).toISOString();
    if (typeof r.started === 'number') r.started = new Date(r.started).toISOString();
    return r;
  });
  let content: string;
  if (format === 'json') content = JSON.stringify(records, null, 2) + '\n';
  else if (format === 'jsonl') content = records.map((r) => JSON.stringify(r) + '\n').join('');
  else if (format === 'csv') {
    const columns = [...new Set(records.flatMap((r) => Object.keys(r)))];
    const cell = (v: unknown): string => {
      if (v === null || v === undefined) return '';
      let s = String(v);
      if (typeof v === 'string' && /^[=+@-]/.test(s)) s = "'" + s;
      return /[",\r\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
    };
    content = columns.length ? [columns.join(','), ...records.map((r) => columns.map((c) => cell(r[c])).join(','))].join('\n') + '\n' : '';
  } else {
    content = '';
  }

  if (format === 'table') {
    const first = records[0];
    const selected = first && 'time' in first ? records.slice(-limit) : records;
    if (out) {
      const columns = [...new Set(selected.flatMap((r) => Object.keys(r)))];
      content = [
        columns.join(' | '),
        ...selected.map((r) => columns.map((c) => r[c] === null || r[c] === undefined ? '' : String(r[c])).join(' | ')),
      ].join('\n') + '\n';
    } else {
      console.table(selected);
      if (selected.length < records.length) console.log('Showing ' + selected.length + ' of ' + records.length + ' rows. Use --limit or --format csv, json or jsonl for more.');
      return;
    }
  }
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, content, { flag: 'wx' });
    console.error('Saved ' + (format === 'table' ? Math.min(records.length, limit) : records.length) + ' rows to ' + out + '.');
  } else {
    process.stdout.write(content);
  }
}
