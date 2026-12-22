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

/** Minimal REST surface used by the candle fetcher, so pagination can be exercised with a stub client. */
export interface CandleSource {
  getCandles(params: {
    coin: string;
    interval: SupportedInterval;
    startTime: number;
    endTime: number;
  }): Promise<Candle[]>;
}

/** Minimal REST surface used by the funding fetcher. */
export interface FundingSource {
  getFundingHistory(params: { coin: string; startTime: number; endTime: number }): Promise<FundingHistory[]>;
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
  /** Optional client override, mainly for unit tests. */
  client?: CandleSource;
}

/** Number of candles requested per page. Kept below the 5,000 candle response cap. */
export const CANDLE_PAGE_SIZE = 4_500;

/**
 * Fetches historical OHLCV candles across arbitrary time windows using
 * RestClient.getCandles and automatic pagination.
 */
/**
 * Fetches historical OHLCV candles across arbitrary time windows using
 * RestClient.getCandles and automatic forward pagination in pages of up to
 * 4,500 candles.
 *
 * Hyperliquid keeps roughly the most recent 5,000 candles for each interval.
 * When a page comes back empty, the fetcher first probes the rest of the
 * requested window in one call: if later candles exist (for example a newly
 * listed market), it jumps to the first available candle; if nothing later
 * exists, it stops. This keeps requests low for windows that start before the
 * retained history.
 */
export async function fetchHistoricalCandles(options: FetchCandlesOptions): Promise<Candle[]> {
  const client: CandleSource = options.client ?? createRestClient(options);
  const coin = normaliseCoin(options.coin);
  const stepMs = INTERVAL_MS[options.interval];
  const chunkSpanMs = stepMs * CANDLE_PAGE_SIZE;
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
      if (windowEnd >= options.endTime || pages >= maxPages) break;
      const later = await client.getCandles({
        coin,
        interval: options.interval,
        startTime: windowEnd + stepMs,
        endTime: options.endTime,
      });
      pages += 1;
      if (later.length === 0) break;
      collected.push(...later);
      const lastLater = later[later.length - 1]!.t;
      // Stop once the probe reached the end of the requested window (one interval of slack for the open candle).
      if (later.length < 5_000 && lastLater + stepMs >= options.endTime - stepMs) break;
      cursor = lastLater + stepMs;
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
  /** Optional client override, mainly for unit tests. */
  client?: FundingSource;
}

/** Funding history responses return at most 500 hourly rows per call. */
export const FUNDING_PAGE_SIZE = 500;

/**
 * Fetches historical hourly funding rates using RestClient.getFundingHistory
 * with forward cursor pagination.
 */
export async function fetchHistoricalFunding(options: FetchFundingOptions): Promise<FundingHistory[]> {
  const client: FundingSource = options.client ?? createRestClient(options);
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
    if (lastTime <= cursor || batch.length < FUNDING_PAGE_SIZE) break;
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
