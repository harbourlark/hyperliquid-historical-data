import { RestClient, WebsocketClient } from '@siebly/hyperliquid-api';
import type { Candle, FundingHistory, UserFill } from '@siebly/hyperliquid-api';
import {
  INTERVAL_MS,
  dedupeAndSortCandles,
  dedupeAndSortFills,
  dedupeAndSortFunding,
  normaliseCoin,
  type SupportedInterval,
} from './utils.js';

export interface ClientOptions {
  testnet?: boolean;
}

export function createRestClient(options: ClientOptions = {}): RestClient {
  return new RestClient({ testnet: Boolean(options.testnet) });
}

const SILENT_LOGGER = {
  trace: () => {},
  info: () => {},
  error: () => {},
};

export function createWsClient(options: ClientOptions = {}): WebsocketClient {
  return new WebsocketClient(
    {
      testnet: Boolean(options.testnet),
      connectionTimeout: 10_000,
    },
    SILENT_LOGGER,
  );
}

export interface FetchCandlesOptions extends ClientOptions {
  coin: string;
  interval: SupportedInterval;
  startTime: number;
  endTime: number;
  maxPages?: number;
}

/**
 * Fetches historical OHLCV candles across arbitrary time windows using
 * RestClient.getCandles and automatic pagination.
 */
export async function fetchHistoricalCandles(options: FetchCandlesOptions): Promise<Candle[]> {
  const client = createRestClient(options);
  const coin = normaliseCoin(options.coin);
  const stepMs = INTERVAL_MS[options.interval];
  const chunkCandles = 4_500;
  const chunkSpanMs = stepMs * chunkCandles;
  const maxPages = options.maxPages ?? 25;

  const collected: Candle[] = [];
  let cursor = options.startTime;
  let pages = 0;

  while (cursor < options.endTime && pages < maxPages) {
    const windowEnd = Math.min(options.endTime, cursor + chunkSpanMs);
    const batch = await client.getCandles({
      coin,
      interval: options.interval,
      startTime: cursor,
      endTime: windowEnd,
    });
    pages += 1;

    if (batch.length === 0) {
      cursor = windowEnd + stepMs;
      continue;
    }

    collected.push(...batch);
    const lastOpen = batch[batch.length - 1]!.t;
    const nextCursor = Math.max(windowEnd + stepMs, lastOpen + stepMs);
    if (nextCursor <= cursor) break;
    cursor = nextCursor;
  }

  return dedupeAndSortCandles(
    collected.filter((c) => c.t >= options.startTime && c.t <= options.endTime),
  );
}

export interface FetchFundingOptions extends ClientOptions {
  coin: string;
  startTime: number;
  endTime: number;
  maxPages?: number;
}

/**
 * Fetches historical hourly funding rates using RestClient.getFundingHistory
 * with forward cursor pagination.
 */
export async function fetchHistoricalFunding(options: FetchFundingOptions): Promise<FundingHistory[]> {
  const client = createRestClient(options);
  const coin = normaliseCoin(options.coin);
  const maxPages = options.maxPages ?? 30;

  const collected: FundingHistory[] = [];
  let cursor = options.startTime;
  let pages = 0;

  while (cursor < options.endTime && pages < maxPages) {
    const batch = await client.getFundingHistory({
      coin,
      startTime: cursor,
      endTime: options.endTime,
    });
    pages += 1;

    if (batch.length === 0) break;
    collected.push(...batch);

    const lastTime = batch[batch.length - 1]!.time;
    if (lastTime <= cursor || batch.length < 500) break;
    cursor = lastTime + 1;
  }

  return dedupeAndSortFunding(
    collected.filter((r) => r.time >= options.startTime && r.time <= options.endTime),
  );
}

export interface FetchFillsOptions extends ClientOptions {
  wallet: string;
  startTime: number;
  endTime: number;
  aggregateByTime?: boolean;
  maxPages?: number;
}

/**
 * Fetches historical trade fills for any public 0x... wallet address using
 * RestClient.getUserFillsByTime.
 */
export async function fetchHistoricalFills(options: FetchFillsOptions): Promise<UserFill[]> {
  const client = createRestClient(options);
  const maxPages = options.maxPages ?? 15;
  const collected: UserFill[] = [];
  let cursor = options.startTime;
  let pages = 0;

  while (cursor < options.endTime && pages < maxPages) {
    const batch = await client.getUserFillsByTime({
      user: options.wallet.trim(),
      startTime: cursor,
      endTime: options.endTime,
      aggregateByTime: options.aggregateByTime,
    });
    pages += 1;

    if (batch.length === 0) break;
    collected.push(...batch);

    const lastTime = batch[batch.length - 1]!.time;
    if (lastTime <= cursor || batch.length < 2_000) break;
    cursor = lastTime + 1;
  }

  return dedupeAndSortFills(
    collected.filter((f) => f.time >= options.startTime && f.time <= options.endTime),
  );
}

export interface RecordCandlesOptions extends ClientOptions {
  coins: string[];
  interval: SupportedInterval;
  durationSec: number;
  onCandle: (candle: Candle) => void;
}

/**
 * Subscribes to live WebSocket candle updates for one or more coins via
 * WebsocketClient (connectionTimeout: 10_000).
 */
export async function recordLiveCandles(options: RecordCandlesOptions): Promise<number> {
  const ws = createWsClient(options);
  const coins = options.coins.map(normaliseCoin);
  let count = 0;

  const extractCandles = (payload: unknown): Candle[] => {
    if (!payload || typeof payload !== 'object') return [];
    const obj = payload as Record<string, unknown>;
    if (obj.channel === 'candle' && obj.data && typeof obj.data === 'object') {
      const data = obj.data as Record<string, unknown>;
      if (typeof data.s === 'string' && typeof data.t === 'number') {
        return [data as unknown as Candle];
      }
    }
    if (typeof obj.s === 'string' && typeof obj.t === 'number' && typeof obj.c === 'string') {
      return [obj as unknown as Candle];
    }
    return [];
  };

  ws.on('message', (message: unknown) => {
    for (const candle of extractCandles(message)) {
      count += 1;
      options.onCandle(candle);
    }
  });

  await ws.subscribe(
    coins.map((coin) => ({
      type: 'candle' as const,
      coin,
      interval: options.interval,
    })),
  );

  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      resolve();
    }, Math.max(1, options.durationSec) * 1_000);
    timer.unref?.();
  });

  ws.closeAll();
  return count;
}
