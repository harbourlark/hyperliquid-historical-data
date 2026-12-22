import type { Candle, FundingHistory, UserFill } from '@siebly/hyperliquid-api';

export type SupportedInterval =
  | '1m'
  | '3m'
  | '5m'
  | '15m'
  | '30m'
  | '1h'
  | '2h'
  | '4h'
  | '8h'
  | '12h'
  | '1d'
  | '3d'
  | '1w'
  | '1M';

export type OutputFormat = 'table' | 'csv' | 'json' | 'jsonl';

export const INTERVAL_MS: Record<SupportedInterval, number> = {
  '1m': 60_000,
  '3m': 3 * 60_000,
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '30m': 30 * 60_000,
  '1h': 3_600_000,
  '2h': 2 * 3_600_000,
  '4h': 4 * 3_600_000,
  '8h': 8 * 3_600_000,
  '12h': 12 * 3_600_000,
  '1d': 86_400_000,
  '3d': 3 * 86_400_000,
  '1w': 7 * 86_400_000,
  '1M': 30 * 86_400_000,
};

export function isSupportedInterval(value: string): value is SupportedInterval {
  return Object.prototype.hasOwnProperty.call(INTERVAL_MS, value);
}

export function parseTimestampMs(input: string): number {
  const trimmed = input.trim();
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    return num < 1_000_000_000_000 ? num * 1000 : num;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid timestamp: "${input}". Use an ISO-8601 string or epoch milliseconds.`);
  }
  return parsed;
}

export function resolveTimeRange(opts: {
  from?: string;
  to?: string;
  days?: number;
  hours?: number;
  nowMs?: number;
}): { startTime: number; endTime: number } {
  const now = opts.nowMs ?? Date.now();
  const endTime = opts.to ? parseTimestampMs(opts.to) : now;
  let startTime: number;
  if (opts.from) {
    startTime = parseTimestampMs(opts.from);
  } else if (opts.hours !== undefined && opts.hours > 0) {
    startTime = endTime - Math.round(opts.hours * 3_600_000);
  } else {
    const days = opts.days !== undefined && opts.days > 0 ? opts.days : 7;
    startTime = endTime - Math.round(days * 86_400_000);
  }
  if (startTime >= endTime) {
    throw new Error('startTime must be earlier than endTime.');
  }
  return { startTime, endTime };
}

export function normaliseCoin(coin: string): string {
  const cleaned = coin.trim();
  if (!cleaned) {
    throw new Error('Coin symbol cannot be empty.');
  }
  return cleaned.includes('/') || cleaned.startsWith('@') ? cleaned : cleaned.toUpperCase();
}

/** Parses a comma separated coin list, normalising symbols and dropping duplicates while keeping order. */
export function parseCoinList(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    if (!part.trim()) continue;
    const coin = normaliseCoin(part);
    if (!seen.has(coin)) {
      seen.add(coin);
      out.push(coin);
    }
  }
  if (out.length === 0) {
    throw new Error('Provide at least one coin via --coins BTC,ETH,SOL.');
  }
  return out;
}

export function safeCoinFileName(coin: string): string {
  return coin.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function isValidWalletAddress(address: string): boolean {
  return /^0x[a-fA-F0-9]{40}$/.test(address.trim());
}

export function dedupeAndSortCandles(candles: readonly Candle[]): Candle[] {
  const byOpen = new Map<number, Candle>();
  for (const c of candles) {
    byOpen.set(c.t, c);
  }
  return [...byOpen.values()].sort((a, b) => a.t - b.t);
}

export function dedupeAndSortFunding(rows: readonly FundingHistory[]): FundingHistory[] {
  const byTime = new Map<number, FundingHistory>();
  for (const r of rows) {
    byTime.set(r.time, r);
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

export function dedupeAndSortFills(fills: readonly UserFill[]): UserFill[] {
  const byKey = new Map<string, UserFill>();
  for (const f of fills) {
    const key = `${f.time}:${f.tid}:${f.oid}`;
    byKey.set(key, f);
  }
  return [...byKey.values()].sort((a, b) => a.time - b.time || a.tid - b.tid);
}

export function csvEscape(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function candlesToCsv(candles: readonly Candle[]): string {
  const header = 'open_time_ms,open_time_iso,close_time_ms,coin,interval,open,high,low,close,volume,trades';
  const rows = candles.map((c) =>
    [
      c.t,
      new Date(c.t).toISOString(),
      c.T,
      c.s,
      c.i,
      c.o,
      c.h,
      c.l,
      c.c,
      c.v,
      c.n,
    ]
      .map(csvEscape)
      .join(','),
  );
  return [header, ...rows].join('\n') + '\n';
}

export function fundingToCsv(rows: readonly FundingHistory[]): string {
  const header = 'time_ms,time_iso,coin,funding_rate,funding_rate_bps,annualised_apr_pct,premium';
  const lines = rows.map((r) => {
    const rate = Number(r.fundingRate);
    const bps = (rate * 10_000).toFixed(4);
    const apr = (rate * 24 * 365 * 100).toFixed(2);
    return [r.time, new Date(r.time).toISOString(), r.coin, r.fundingRate, bps, apr, r.premium]
      .map(csvEscape)
      .join(',');
  });
  return [header, ...lines].join('\n') + '\n';
}

export function fillsToCsv(fills: readonly UserFill[]): string {
  const header = 'time_ms,time_iso,coin,side,dir,price,size,notional_usd,fee,fee_token,closed_pnl,crossed,oid,tid,hash';
  const lines = fills.map((f) => {
    const notional = (Number(f.px) * Number(f.sz)).toFixed(4);
    return [
      f.time,
      new Date(f.time).toISOString(),
      f.coin,
      f.side === 'B' ? 'BUY' : 'SELL',
      f.dir,
      f.px,
      f.sz,
      notional,
      f.fee,
      f.feeToken,
      f.closedPnl,
      f.crossed,
      f.oid,
      f.tid,
      f.hash,
    ]
      .map(csvEscape)
      .join(',');
  });
  return [header, ...lines].join('\n') + '\n';
}

export function toJsonl<T>(items: readonly T[]): string {
  return items.map((item) => JSON.stringify(item)).join('\n') + (items.length > 0 ? '\n' : '');
}

export interface CandleSummary {
  count: number;
  firstTime: string | null;
  lastTime: string | null;
  open: number | null;
  close: number | null;
  high: number | null;
  low: number | null;
  changePct: number | null;
  totalVolume: number;
  totalTrades: number;
}

export function summariseCandles(candles: readonly Candle[]): CandleSummary {
  if (candles.length === 0) {
    return {
      count: 0,
      firstTime: null,
      lastTime: null,
      open: null,
      close: null,
      high: null,
      low: null,
      changePct: null,
      totalVolume: 0,
      totalTrades: 0,
    };
  }
  const first = candles[0]!;
  const last = candles[candles.length - 1]!;
  const open = Number(first.o);
  const close = Number(last.c);
  let high = -Infinity;
  let low = Infinity;
  let totalVolume = 0;
  let totalTrades = 0;
  for (const c of candles) {
    const h = Number(c.h);
    const l = Number(c.l);
    if (h > high) high = h;
    if (l < low) low = l;
    totalVolume += Number(c.v);
    totalTrades += Number(c.n);
  }
  const changePct = open > 0 ? ((close - open) / open) * 100 : null;
  return {
    count: candles.length,
    firstTime: new Date(first.t).toISOString(),
    lastTime: new Date(last.t).toISOString(),
    open,
    close,
    high,
    low,
    changePct,
    totalVolume,
    totalTrades,
  };
}

export interface FundingSummary {
  count: number;
  firstTime: string | null;
  lastTime: string | null;
  meanHourlyRate: number;
  annualisedAprPct: number;
  cumulativePct: number;
  minRate: number;
  maxRate: number;
  /** Median hourly funding rate (decimal). */
  medianHourlyRate: number;
  /** Hourly samples with a positive funding rate (longs pay shorts). */
  positiveCount: number;
  /** Hourly samples with a negative funding rate (shorts pay longs). */
  negativeCount: number;
  /** Lowest hourly rate expressed as annualised APR in percent. */
  minAnnualisedAprPct: number;
  /** Highest hourly rate expressed as annualised APR in percent. */
  maxAnnualisedAprPct: number;
}

export function summariseFunding(rows: readonly FundingHistory[]): FundingSummary {
  if (rows.length === 0) {
    return {
      count: 0,
      firstTime: null,
      lastTime: null,
      meanHourlyRate: 0,
      annualisedAprPct: 0,
      cumulativePct: 0,
      minRate: 0,
      maxRate: 0,
      medianHourlyRate: 0,
      positiveCount: 0,
      negativeCount: 0,
      minAnnualisedAprPct: 0,
      maxAnnualisedAprPct: 0,
    };
  }
  let sum = 0;
  let minRate = Infinity;
  let maxRate = -Infinity;
  let positiveCount = 0;
  let negativeCount = 0;
  const rates: number[] = [];
  for (const r of rows) {
    const val = Number(r.fundingRate);
    sum += val;
    rates.push(val);
    if (val > 0) positiveCount += 1;
    if (val < 0) negativeCount += 1;
    if (val < minRate) minRate = val;
    if (val > maxRate) maxRate = val;
  }
  const mean = sum / rows.length;
  rates.sort((a, b) => a - b);
  const mid = Math.floor(rates.length / 2);
  const medianHourlyRate = rates.length % 2 === 1 ? rates[mid]! : (rates[mid - 1]! + rates[mid]!) / 2;
  return {
    count: rows.length,
    firstTime: new Date(rows[0]!.time).toISOString(),
    lastTime: new Date(rows[rows.length - 1]!.time).toISOString(),
    meanHourlyRate: mean,
    annualisedAprPct: mean * 24 * 365 * 100,
    cumulativePct: sum * 100,
    minRate,
    maxRate,
    medianHourlyRate,
    positiveCount,
    negativeCount,
    minAnnualisedAprPct: minRate * 24 * 365 * 100,
    maxAnnualisedAprPct: maxRate * 24 * 365 * 100,
  };
}

export interface FillSummary {
  count: number;
  firstTime: string | null;
  lastTime: string | null;
  totalNotionalUsd: number;
  totalFees: number;
  realisedPnl: number;
  coins: string[];
}

export function summariseFills(fills: readonly UserFill[]): FillSummary {
  if (fills.length === 0) {
    return {
      count: 0,
      firstTime: null,
      lastTime: null,
      totalNotionalUsd: 0,
      totalFees: 0,
      realisedPnl: 0,
      coins: [],
    };
  }
  let totalNotionalUsd = 0;
  let totalFees = 0;
  let realisedPnl = 0;
  const coinSet = new Set<string>();
  for (const f of fills) {
    totalNotionalUsd += Number(f.px) * Number(f.sz);
    totalFees += Number(f.fee);
    realisedPnl += Number(f.closedPnl);
    coinSet.add(f.coin);
  }
  return {
    count: fills.length,
    firstTime: new Date(fills[0]!.time).toISOString(),
    lastTime: new Date(fills[fills.length - 1]!.time).toISOString(),
    totalNotionalUsd,
    totalFees,
    realisedPnl,
    coins: [...coinSet].sort(),
  };
}

export function formatNumber(n: number, decimals = 2): string {
  return n.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

export function formatUsd(n: number): string {
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs >= 1_000_000_000) return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`;
  return `${sign}$${abs.toFixed(2)}`;
}
