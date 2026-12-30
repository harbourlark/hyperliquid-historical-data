import type { RestClient } from '@siebly/hyperliquid-api';
import { normaliseWallets } from './accounts.js';
import { createRestClient, type ClientOptions } from './fetchers.js';
import { normaliseCoin } from './utils.js';

export type WalletActivitySource = Pick<
  RestClient,
  'getUserFundingHistory' | 'getTwapHistory' | 'getUserTwapSliceFillsByTime'
>;

export type WalletActivityCommand = 'funding-payments' | 'twaps' | 'twap-fills';

export interface WalletActivityOptions extends ClientOptions {
  command: WalletActivityCommand;
  wallets: readonly string[];
  startTime: number;
  endTime: number;
  coins?: readonly string[];
  statuses?: readonly string[];
  twapId?: number;
  maxPages?: number;
  client?: WalletActivitySource;
}

export interface WalletFundingPayment {
  wallet: string;
  time: number;
  coin: string;
  payment: number;
  positionSize: number;
  fundingRate: number;
  samples: number | null;
  hash: string;
}

export interface WalletTwap {
  wallet: string;
  time: number;
  started: number;
  twapId: number | null;
  coin: string;
  side: 'buy' | 'sell';
  status: string;
  error: string | null;
  size: number;
  executedSize: number;
  executedValue: number;
  averagePrice: number | null;
  completionPercent: number;
  minutes: number;
  reduceOnly: boolean;
  randomise: boolean;
  stopPrice: number | null;
  triggerPrice: number | null;
}

export interface WalletTwapFill {
  wallet: string;
  time: number;
  twapId: number;
  tradeId: number;
  coin: string;
  side: 'buy' | 'sell';
  price: number;
  size: number;
  value: number;
  realisedPnl: number;
  hash: string;
}

export type WalletActivityRow = WalletFundingPayment | WalletTwap | WalletTwapFill;

function numeric(value: string | number): number {
  const n = Number(value);
  if (value === '' || !Number.isFinite(n)) throw new Error('Hyperliquid returned a non-numeric wallet activity value.');
  return n;
}

async function paginate<T extends { time: number }>(
  load: (start: number, end: number) => Promise<T[]>,
  start: number,
  end: number,
  maxPages: number,
  pageSize: number,
): Promise<{ rows: T[]; complete: boolean }> {
  const rows: T[] = [];
  let cursor = start;
  let previousBoundary = new Map<string, number>();
  for (let page = 0; page < maxPages; page++) {
    const data = [...await load(cursor, end)].sort((a, b) => a.time - b.time);
    for (const row of data) {
      if (row.time < start || row.time > end) continue;
      if (row.time === cursor) {
        const key = JSON.stringify(row);
        const count = previousBoundary.get(key) ?? 0;
        if (count > 0) {
          previousBoundary.set(key, count - 1);
          continue;
        }
      }
      if (row.time < cursor) continue;
      rows.push(row);
    }
    if (data.length < pageSize) return { rows, complete: true };
    const last = data[data.length - 1]!.time;
    if (last <= cursor) throw new Error('Unable to advance through wallet events sharing one timestamp.');
    if (last >= end) return { rows, complete: true };
    cursor = last;
    previousBoundary = new Map();
    for (const row of data) {
      if (row.time === last) {
        const key = JSON.stringify(row);
        previousBoundary.set(key, (previousBoundary.get(key) ?? 0) + 1);
      }
    }
  }
  return { rows, complete: false };
}

export async function fetchWalletActivity(
  options: WalletActivityOptions,
): Promise<{ rows: WalletActivityRow[]; complete: boolean }> {
  const wallets = normaliseWallets(options.wallets);
  const { startTime, endTime } = options;
  if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime) || startTime < 0 || startTime >= endTime) {
    throw new Error('Provide a valid time range in milliseconds.');
  }
  const maxPages = options.maxPages ?? 25;
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 100) {
    throw new Error('--max-pages must be an integer from 1 to 100.');
  }
  const coins = new Set((options.coins ?? []).map(normaliseCoin));
  const statuses = new Set(options.statuses ?? []);
  const client = options.client ?? createRestClient(options);
  const rows: WalletActivityRow[] = [];
  let complete = true;

  for (const wallet of wallets) {
    let selected: WalletActivityRow[] = [];
    if (options.command === 'funding-payments') {
      const result = await paginate(
        (start, end) => client.getUserFundingHistory({ user: wallet, startTime: start, endTime: end }),
        startTime, endTime, maxPages, 500,
      );
      complete &&= result.complete;
      selected = result.rows.map((r) => ({
        wallet,
        time: r.time,
        coin: r.delta.coin,
        payment: numeric(r.delta.usdc),
        positionSize: numeric(r.delta.szi),
        fundingRate: numeric(r.delta.fundingRate),
        samples: r.delta.nSamples ?? null,
        hash: r.hash,
      }));
    } else if (options.command === 'twaps') {
      const data = await client.getTwapHistory({ user: wallet });
      selected = data.flatMap((r): WalletTwap[] => {
        const time = r.time < 1e11 ? r.time * 1000 : r.time;
        if (time < startTime || time > endTime) return [];
        const s = r.state;
        const size = numeric(s.sz);
        const executed = numeric(s.executedSz);
        const value = numeric(s.executedNtl);
        return [{
          wallet,
          time,
          started: s.timestamp < 1e11 ? s.timestamp * 1000 : s.timestamp,
          twapId: r.twapId ?? null,
          coin: s.coin,
          side: s.side === 'B' ? 'buy' : 'sell',
          status: r.status.status,
          error: 'description' in r.status ? r.status.description : null,
          size,
          executedSize: executed,
          executedValue: value,
          averagePrice: executed ? value / executed : null,
          completionPercent: size ? executed / size * 100 : 0,
          minutes: s.minutes,
          reduceOnly: s.reduceOnly,
          randomise: s.randomize,
          stopPrice: s.stopPx == null ? null : numeric(s.stopPx),
          triggerPrice: s.trigger ? numeric(s.trigger.px) : null,
        }];
      });
    } else {
      const result = await paginate(
        async (start, end) => {
          const data = await client.getUserTwapSliceFillsByTime({ user: wallet, startTime: start, endTime: end });
          return data.map((r) => ({ ...r, time: r.fill.time }));
        },
        startTime, endTime, maxPages, 2000,
      );
      complete &&= result.complete;
      selected = result.rows.map((r) => {
        const f = r.fill;
        const price = numeric(f.px);
        const size = numeric(f.sz);
        return {
          wallet,
          time: f.time,
          twapId: r.twapId,
          tradeId: f.tid,
          coin: f.coin,
          side: f.side === 'B' ? 'buy' : 'sell',
          price,
          size,
          value: price * size,
          realisedPnl: numeric(f.closedPnl),
          hash: f.hash,
        };
      });
    }
    for (const row of selected) {
      if (coins.size && !coins.has(row.coin)) continue;
      if (statuses.size && (!('status' in row) || !statuses.has(row.status))) continue;
      if (options.twapId !== undefined && (!('twapId' in row) || row.twapId !== options.twapId)) continue;
      rows.push(row);
    }
  }
  rows.sort((a, b) => a.time - b.time || a.wallet.localeCompare(b.wallet));
  return { rows, complete };
}

export interface WalletActivitySummary {
  wallet: string;
  coin: string;
  period: string | null;
  count: number;
  received?: number;
  paid?: number;
  netPayment?: number;
  buyValue?: number;
  sellValue?: number;
  totalValue?: number;
  realisedPnl?: number;
}

export function summariseWalletActivity(
  rows: readonly WalletActivityRow[],
  daily = false,
): WalletActivitySummary[] {
  const groups = new Map<string, WalletActivitySummary>();
  for (const row of rows) {
    const period = daily ? new Date(row.time).toISOString().slice(0, 10) : null;
    const key = JSON.stringify([row.wallet, row.coin, period]);
    let g = groups.get(key);
    if (!g) {
      g = 'payment' in row
        ? { wallet: row.wallet, coin: row.coin, period, count: 0, received: 0, paid: 0, netPayment: 0 }
        : { wallet: row.wallet, coin: row.coin, period, count: 0, buyValue: 0, sellValue: 0, totalValue: 0, ...('realisedPnl' in row ? { realisedPnl: 0 } : {}) };
      groups.set(key, g);
    }
    g.count++;
    if ('payment' in row) {
      if (row.payment > 0) g.received! += row.payment;
      else g.paid! -= row.payment;
      g.netPayment! += row.payment;
    } else {
      const value = 'executedValue' in row ? row.executedValue : row.value;
      if (row.side === 'buy') g.buyValue! += value;
      else g.sellValue! += value;
      g.totalValue! += value;
      if ('realisedPnl' in row) g.realisedPnl! += row.realisedPnl;
    }
  }
  return [...groups.values()].sort((a, b) =>
    (a.period ?? '').localeCompare(b.period ?? '') ||
    a.wallet.localeCompare(b.wallet) ||
    a.coin.localeCompare(b.coin));
}
