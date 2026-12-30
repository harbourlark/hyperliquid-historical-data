import type {
  GetUserNonFundingLedgerUpdatesRequest,
  PortfolioEntry,
  PortfolioPeriod,
  UserNonFundingLedgerUpdate,
} from '@siebly/hyperliquid-api';
import { createRestClient, type ClientOptions } from './fetchers.js';
import { isValidWalletAddress } from './utils.js';

export const PORTFOLIO_PERIODS: readonly PortfolioPeriod[] = [
  'day', 'week', 'month', 'allTime', 'perpDay', 'perpWeek', 'perpMonth', 'perpAllTime',
];

export interface AccountHistorySource {
  getPortfolio(params: { user: string }): Promise<PortfolioEntry[]>;
  getUserNonFundingLedgerUpdates(params: GetUserNonFundingLedgerUpdatesRequest): Promise<UserNonFundingLedgerUpdate[]>;
}

export interface PortfolioPoint {
  wallet: string;
  period: PortfolioPeriod;
  time: number;
  accountValue: number | null;
  pnl: number | null;
}

export interface PortfolioSeries {
  wallet: string;
  period: PortfolioPeriod;
  volume: number;
  startValue: number | null;
  endValue: number | null;
  valueChange: number | null;
  pnlChange: number | null;
  maxDrawdown: number | null;
  points: PortfolioPoint[];
}

export interface FetchPortfolioOptions extends ClientOptions {
  wallets: readonly string[];
  periods: readonly PortfolioPeriod[];
  startTime?: number;
  endTime?: number;
  client?: AccountHistorySource;
}

function finite(value: string | number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error('Hyperliquid returned a non-numeric account value.');
  return n;
}

export function normaliseWallets(wallets: readonly string[]): string[] {
  const result = [...new Set(wallets.map((w) => w.trim().toLowerCase()))];
  if (result.length === 0 || result.length > 10) throw new Error('Provide between 1 and 10 wallet addresses.');
  for (const w of result) if (!isValidWalletAddress(w)) throw new Error('Invalid wallet address: ' + w);
  return result;
}

export async function fetchPortfolioHistory(options: FetchPortfolioOptions): Promise<PortfolioSeries[]> {
  const wallets = normaliseWallets(options.wallets);
  const periods = [...new Set(options.periods)];
  if (!periods.length || periods.some((p) => !PORTFOLIO_PERIODS.includes(p))) {
    throw new Error('Choose portfolio periods from: ' + PORTFOLIO_PERIODS.join(', ') + '.');
  }
  if (options.startTime !== undefined && options.endTime !== undefined && options.startTime > options.endTime) {
    throw new Error('Start time must not be after end time.');
  }
  const client = options.client ?? createRestClient(options);
  const result: PortfolioSeries[] = [];
  for (const wallet of wallets) {
    const entries = await client.getPortfolio({ user: wallet });
    for (const period of periods) {
      const data = entries.find(([p]) => p === period)?.[1];
      const points = new Map<number, PortfolioPoint>();
      const point = (time: number): PortfolioPoint => {
        let p = points.get(time);
        if (!p) {
          p = { wallet, period, time, accountValue: null, pnl: null };
          points.set(time, p);
        }
        return p;
      };
      if (data) {
        for (const [t, v] of data.accountValueHistory) point(t).accountValue = finite(v);
        for (const [t, v] of data.pnlHistory) point(t).pnl = finite(v);
      }
      const selected = [...points.values()]
        .filter((p) => (options.startTime === undefined || p.time >= options.startTime) &&
          (options.endTime === undefined || p.time <= options.endTime))
        .sort((a, b) => a.time - b.time);
      const values = selected.flatMap((p) => p.accountValue === null ? [] : [p.accountValue]);
      const pnls = selected.flatMap((p) => p.pnl === null ? [] : [p.pnl]);
      let peak: number | null = null;
      let drawdown = 0;
      for (const pnl of pnls) {
        peak = peak === null ? pnl : Math.max(peak, pnl);
        drawdown = Math.max(drawdown, peak - pnl);
      }
      const startValue = values[0] ?? null;
      const endValue = values[values.length - 1] ?? null;
      result.push({
        wallet,
        period,
        volume: data ? finite(data.vlm) : 0,
        startValue,
        endValue,
        valueChange: startValue !== null && endValue !== null ? endValue - startValue : null,
        pnlChange: pnls.length ? pnls[pnls.length - 1]! - pnls[0]! : null,
        maxDrawdown: pnls.length ? drawdown : null,
        points: selected,
      });
    }
  }
  return result;
}

export interface LedgerRow {
  wallet: string;
  time: number;
  type: string;
  token: string | null;
  amount: number | null;
  source: string | null;
  destination: string | null;
  hash: string;
}

export interface FetchLedgerOptions extends ClientOptions {
  wallets: readonly string[];
  startTime: number;
  endTime: number;
  types?: readonly string[];
  tokens?: readonly string[];
  minAmount?: number;
  maxPages?: number;
  client?: AccountHistorySource;
}

export interface LedgerResult {
  rows: LedgerRow[];
  complete: boolean;
  summary: Array<{ wallet: string; type: string; token: string | null; count: number; amount: number | null }>;
}

export function normaliseLedgerUpdate(wallet: string, update: UserNonFundingLedgerUpdate): LedgerRow {
  const d: Record<string, unknown> = update.delta;
  const str = (key: string): string | null => typeof d[key] === 'string' ? d[key] : null;
  let token = str('token');
  let raw: unknown = d.amount;
  if (d.type === 'vaultWithdraw') {
    raw = d.netWithdrawnUsd;
    token = 'USD';
  } else if (d.type === 'liquidation') {
    raw = d.liquidatedNtlPos;
    token = 'USD';
  } else if (raw === undefined && d.usdc !== undefined) {
    raw = d.usdc;
    token = 'USDC';
  }
  const amount = raw === undefined || raw === null || raw === '' ? null : finite(raw as string | number);
  return {
    wallet,
    time: update.time,
    type: update.delta.type,
    token,
    amount,
    source: str('user'),
    destination: str('destination') ?? str('vault'),
    hash: update.hash,
  };
}

export async function fetchLedgerHistory(options: FetchLedgerOptions): Promise<LedgerResult> {
  const wallets = normaliseWallets(options.wallets);
  const { startTime, endTime } = options;
  if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime) || startTime < 0 || startTime > endTime) {
    throw new Error('Provide a valid ledger time range in milliseconds.');
  }
  const maxPages = options.maxPages ?? 25;
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 100) throw new Error('--max-pages must be an integer from 1 to 100.');
  if (options.minAmount !== undefined && (!Number.isFinite(options.minAmount) || options.minAmount < 0)) {
    throw new Error('--min-amount must be a non-negative number.');
  }
  const types = new Set(options.types ?? []);
  const tokens = new Set((options.tokens ?? []).map((t) => t.toUpperCase()));
  const client = options.client ?? createRestClient(options);
  const rows: LedgerRow[] = [];
  let complete = true;

  for (const wallet of wallets) {
    let cursor = startTime;
    let overlap = new Map<string, number>();
    let finished = false;
    for (let pageNumber = 0; pageNumber < maxPages; pageNumber++) {
      const page = await client.getUserNonFundingLedgerUpdates({ user: wallet, startTime: cursor, endTime });
      const sorted = [...page].sort((a, b) => a.time - b.time);
      for (const update of sorted) {
        const key = JSON.stringify(update);
        if (update.time === cursor && (overlap.get(key) ?? 0) > 0) {
          overlap.set(key, overlap.get(key)! - 1);
          continue;
        }
        if (update.time < startTime || update.time > endTime) continue;
        const row = normaliseLedgerUpdate(wallet, update);
        if (types.size && !types.has(row.type)) continue;
        if (tokens.size && (!row.token || !tokens.has(row.token.toUpperCase()))) continue;
        if (options.minAmount !== undefined && (row.amount === null || Math.abs(row.amount) < options.minAmount)) continue;
        rows.push(row);
      }
      if (page.length < 500) {
        finished = true;
        break;
      }
      const last = sorted[sorted.length - 1]!.time;
      if (last < cursor || last === cursor) {
        throw new Error('Unable to advance through ledger events sharing one timestamp.');
      }
      cursor = last;
      overlap = new Map();
      for (const update of sorted) {
        if (update.time === last) {
          const key = JSON.stringify(update);
          overlap.set(key, (overlap.get(key) ?? 0) + 1);
        }
      }
    }
    if (!finished) complete = false;
  }
  rows.sort((a, b) => a.time - b.time || a.wallet.localeCompare(b.wallet));
  const groups = new Map<string, LedgerResult['summary'][number]>();
  for (const r of rows) {
    const key = JSON.stringify([r.wallet, r.type, r.token]);
    const g = groups.get(key) ?? { wallet: r.wallet, type: r.type, token: r.token, count: 0, amount: null };
    g.count++;
    if (r.amount !== null) g.amount = (g.amount ?? 0) + r.amount;
    groups.set(key, g);
  }
  return { rows, complete, summary: [...groups.values()] };
}
