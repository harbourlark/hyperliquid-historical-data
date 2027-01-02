#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Candle, FundingHistory, UserFill } from '@siebly/hyperliquid-api';
import {
  fetchHistoricalCandles,
  fetchHistoricalFills,
  fetchHistoricalFunding,
  recordLiveCandles,
} from './fetchers.js';
import { ALIGN_HELP, runAlignCli } from './align-cli.js';
import { MERGE_HELP, runMergeCli } from './merge-cli.js';
import { FUNDING_JOIN_HELP, runFundingJoinCli } from './funding-join-cli.js';
import { SERVE_HELP, runServeCli } from './serve.js';
import { SEASONALITY_HELP, runSeasonalityCli } from './seasonality-cli.js';
import { SQLITE_HELP, runSqliteCli } from './sqlite-cli.js';
import { ARCHIVE_HELP, runExportCli, runSyncCli } from './archive-cli.js';
import { ACCOUNTS_HELP, runAccountsCli } from './accounts-cli.js';
import {
  batchSummaryToCsv,
  renderBatchTable,
  runBatchDownload,
  type BatchFileFormat,
  type BatchKind,
} from './batch.js';
import {
  candleWindowCoverage,
  detectCandleGaps,
  detectFundingGaps,
  formatGapLine,
  fundingWindowCoverage,
} from './quality.js';
import {
  candlesToCsv,
  fillsToCsv,
  formatNumber,
  formatUsd,
  fundingToCsv,
  isSupportedInterval,
  isValidWalletAddress,
  normaliseCoin,
  parseCoinList,
  resolveTimeRange,
  summariseCandles,
  summariseFills,
  summariseFunding,
  toJsonl,
  type OutputFormat,
  type SupportedInterval,
} from './utils.js';

interface ParsedArgs {
  command: string;
  flags: Map<string, string | boolean>;
  positionals: string[];
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const args = argv.slice(2);
  const command = args[0] && !args[0].startsWith('-') ? args[0] : 'help';
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];

  for (let i = command === 'help' && args[0]?.startsWith('-') ? 0 : 1; i < args.length; i += 1) {
    const token = args[i]!;
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags.set(token.slice(2, eq), token.slice(eq + 1));
      } else {
        const key = token.slice(2);
        const next = args[i + 1];
        if (next && !next.startsWith('--')) {
          flags.set(key, next);
          i += 1;
        } else {
          flags.set(key, true);
        }
      }
    } else if (token === '-h') {
      flags.set('help', true);
    } else {
      positionals.push(token);
    }
  }
  return { command, flags, positionals };
}

function getString(flags: Map<string, string | boolean>, key: string, fallback?: string): string | undefined {
  const val = flags.get(key);
  if (typeof val === 'string') return val;
  return fallback;
}

function getNumber(flags: Map<string, string | boolean>, key: string, fallback?: number): number | undefined {
  const val = flags.get(key);
  if (typeof val === 'string') {
    const parsed = Number(val);
    if (Number.isNaN(parsed)) {
      throw new Error(`Flag --${key} expects a number, received "${val}".`);
    }
    return parsed;
  }
  return fallback;
}

function getBool(flags: Map<string, string | boolean>, key: string): boolean {
  const val = flags.get(key);
  return val === true || val === 'true' || val === '1';
}

function parseFormat(flags: Map<string, string | boolean>): OutputFormat {
  if (getBool(flags, 'json')) return 'json';
  const raw = (getString(flags, 'format', 'table') ?? 'table').toLowerCase();
  if (raw === 'table' || raw === 'csv' || raw === 'json' || raw === 'jsonl') {
    return raw;
  }
  throw new Error(`Unsupported --format "${raw}". Choose table, csv, json, or jsonl.`);
}

function parseInterval(flags: Map<string, string | boolean>, fallback: SupportedInterval = '1h'): SupportedInterval {
  const raw = getString(flags, 'interval', fallback) ?? fallback;
  if (!isSupportedInterval(raw)) {
    throw new Error(`Unsupported --interval "${raw}". Supported: 1m, 3m, 5m, 15m, 30m, 1h, 2h, 4h, 8h, 12h, 1d, 3d, 1w, 1M.`);
  }
  return raw;
}

function writeOutputFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

function printHelp(): void {
  console.log(`hyperliquid-historical-data (hl-data)
Download Hyperliquid historical OHLCV candles, funding rate history, wallet fills,
and live WebSocket candle datasets via @siebly/hyperliquid-api.

Zero API key required. Supports mainnet and testnet (--testnet).

Commands:
  candles   Download paginated historical OHLCV candles for a coin
  funding   Download historical hourly funding rates and premiums for a perp coin
  fills     Download historical trade fills for any public 0x... wallet address
  dataset   Bundle multi-coin OHLCV + funding history for backtesting (dry-run default, --live writes files)
  record    Stream live WebSocket candles (dry-run default, --live appends to --out)
  batch     Download candles or funding for several coins with per-coin files and gap checks

Sync commands:
  sync      Create or incrementally update persistent local archives (dry-run default, --live writes files)
  export    Export or resample a saved archive offline
  diff      Compare two saved archives and show added, removed and changed rows
  merge     Merge saved candle or funding archives of the same series offline

Batch flags:
  --coins <list>         Comma separated coins, for example BTC,ETH,SOL
  --kind <kind>          candles | funding (default: candles)
  --out-dir <dir>        Directory for per-coin files (default: ./data)
  --combined             Also write one combined file with every coin
  --summary              With --format csv or jsonl, print the per-coin summary instead of the table
                         candles --coins <list> and funding --coins <list> run the same batch download
  --live                 Write the files (batch is a dry-run preview by default)

Common flags:
  --testnet              Use Hyperliquid testnet instead of mainnet
  --json                 Output structured JSON
  --format <fmt>         table | csv | json | jsonl (default: table)
  --out <path>           Write formatted output to a file (with --live for dataset/record)
  --days <n>             Lookback window in days (default: 7)
  --hours <n>            Lookback window in hours (overrides --days)
  --from <iso|ms>        Start timestamp (ISO-8601 or epoch ms)
  --to <iso|ms>          End timestamp (ISO-8601 or epoch ms, default: now)

${ACCOUNTS_HELP}
${ARCHIVE_HELP}${ALIGN_HELP}${MERGE_HELP}${SEASONALITY_HELP}${FUNDING_JOIN_HELP}${SERVE_HELP}${SQLITE_HELP}
Examples:
  hl-data sync --coins BTC,ETH --interval 1m --days 3 --csv --live
  hl-data export --file ./data/archives/BTC_mainnet_candles_1m.archive.json --resample 15m --out ./data/btc-15m.csv
  hl-data candles --coin BTC --interval 1h --days 3
  hl-data candles --coin ETH --interval 15m --days 7 --format csv --out ./eth-15m.csv
  hl-data funding --coin BTC --days 14 --limit 10
  hl-data fills --wallet 0x7fdafde5cfb5465924316eced2d3715494c517d1 --days 7 --limit 10
  hl-data dataset --coins BTC,ETH,SOL --interval 1h --days 7 --out-dir ./data
  hl-data record --coins BTC,ETH --interval 1m --duration 10
  hl-data batch --coins BTC,ETH,SOL --interval 1h --days 30 --format jsonl --out-dir ./data --live
  hl-data batch --kind funding --coins BTC,ETH,SOL,HYPE --days 90 --format csv --combined --live
`);
}

function renderCandlesTable(candles: readonly Candle[], limit: number, coin: string, interval: string, testnet: boolean): void {
  const summary = summariseCandles(candles);
  const net = testnet ? 'testnet' : 'mainnet';
  console.log(`Hyperliquid historical candles (${net}, ${coin} ${interval}, ${summary.count} candles)`);
  if (summary.count === 0) {
    console.log('No candles returned for this time range.');
    return;
  }
  const changeStr = summary.changePct !== null ? `${summary.changePct >= 0 ? '+' : ''}${summary.changePct.toFixed(2)}%` : 'n/a';
  console.log(
    `Range: ${summary.firstTime} to ${summary.lastTime}  |  High: ${formatNumber(summary.high ?? 0, 2)}  |  Low: ${formatNumber(summary.low ?? 0, 2)}  |  Change: ${changeStr}  |  Volume: ${formatNumber(summary.totalVolume, 2)}`,
  );
  console.log('');
  console.log('Open time (UTC)       Open        High         Low       Close       Volume  Trades');
  console.log('--------------------  ----------  ----------  ----------  ----------  ----------  ------');
  const slice = candles.slice(-limit);
  for (const c of slice) {
    const ts = new Date(c.t).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
    console.log(
      `${ts}  ${formatNumber(Number(c.o), 2).padStart(10)}  ${formatNumber(Number(c.h), 2).padStart(10)}  ${formatNumber(Number(c.l), 2).padStart(10)}  ${formatNumber(Number(c.c), 2).padStart(10)}  ${formatNumber(Number(c.v), 2).padStart(10)}  ${String(c.n).padStart(6)}`,
    );
  }
}

function renderFundingTable(rows: readonly FundingHistory[], limit: number, coin: string, testnet: boolean): void {
  const summary = summariseFunding(rows);
  const net = testnet ? 'testnet' : 'mainnet';
  console.log(`Hyperliquid funding history (${net}, ${coin}, ${summary.count} hourly samples)`);
  if (summary.count === 0) {
    console.log('No funding rows returned for this time range.');
    return;
  }
  console.log(
    `Mean hourly: ${(summary.meanHourlyRate * 100).toFixed(5)}%  |  Annualised APR: ${summary.annualisedAprPct.toFixed(2)}%  |  Cumulative: ${summary.cumulativePct.toFixed(4)}%`,
  );
  console.log(
    `Min hourly: ${(summary.minRate * 100).toFixed(5)}% (${summary.minAnnualisedAprPct.toFixed(2)}% APR)  |  Max hourly: ${(summary.maxRate * 100).toFixed(5)}% (${summary.maxAnnualisedAprPct.toFixed(2)}% APR)  |  Median hourly: ${(summary.medianHourlyRate * 100).toFixed(5)}%  |  Positive: ${summary.positiveCount}  |  Negative: ${summary.negativeCount}`,
  );
  console.log('');
  console.log('Time (UTC)            Rate (%)     Rate (bps)  Annualised APR  Premium (%)');
  console.log('--------------------  -----------  ----------  --------------  -----------');
  for (const r of rows.slice(-limit)) {
    const ts = new Date(r.time).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
    const rate = Number(r.fundingRate);
    const pct = (rate * 100).toFixed(5) + '%';
    const bps = (rate * 10_000).toFixed(4);
    const apr = (rate * 24 * 365 * 100).toFixed(2) + '%';
    const prem = (Number(r.premium) * 100).toFixed(5) + '%';
    console.log(
      `${ts}  ${pct.padStart(11)}  ${bps.padStart(10)}  ${apr.padStart(14)}  ${prem.padStart(11)}`,
    );
  }
}

function renderFillsTable(fills: readonly UserFill[], limit: number, wallet: string, testnet: boolean): void {
  const summary = summariseFills(fills);
  const net = testnet ? 'testnet' : 'mainnet';
  console.log(`Hyperliquid wallet trade history (${net}, ${wallet}, ${summary.count} fills)`);
  if (summary.count === 0) {
    console.log('No fills returned for this wallet and time range.');
    return;
  }
  console.log(
    `Volume: ${formatUsd(summary.totalNotionalUsd)}  |  Fees: ${formatUsd(summary.totalFees)}  |  Realised PnL: ${formatUsd(summary.realisedPnl)}  |  Coins: ${summary.coins.slice(0, 8).join(', ')}`,
  );
  console.log('');
  console.log('Time (UTC)            Coin    Side  Direction         Price        Size     Notional  Closed PnL');
  console.log('--------------------  ------  ----  --------------  ----------  ----------  ----------  ----------');
  for (const f of fills.slice(-limit)) {
    const ts = new Date(f.time).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
    const side = f.side === 'B' ? 'BUY' : 'SELL';
    const notional = Number(f.px) * Number(f.sz);
    console.log(
      `${ts}  ${f.coin.padEnd(6)}  ${side.padEnd(4)}  ${f.dir.slice(0, 14).padEnd(14)}  ${formatNumber(Number(f.px), 2).padStart(10)}  ${formatNumber(Number(f.sz), 4).padStart(10)}  ${formatUsd(notional).padStart(10)}  ${formatUsd(Number(f.closedPnl)).padStart(10)}`,
    );
  }
}

async function runCandles(flags: Map<string, string | boolean>): Promise<void> {
  if (flags.has('coins')) {
    flags.set('kind', 'candles');
    await runBatch(flags);
    return;
  }
  const testnet = getBool(flags, 'testnet') || process.env.HL_TESTNET === 'true';
  const coin = normaliseCoin(getString(flags, 'coin', process.env.HL_DEFAULT_COIN ?? 'BTC')!);
  const interval = parseInterval(flags, (process.env.HL_DEFAULT_INTERVAL as SupportedInterval) || '1h');
  const format = parseFormat(flags);
  const limit = getNumber(flags, 'limit', 12)!;
  const out = getString(flags, 'out');
  const { startTime, endTime } = resolveTimeRange({
    from: getString(flags, 'from'),
    to: getString(flags, 'to'),
    days: getNumber(flags, 'days'),
    hours: getNumber(flags, 'hours'),
  });

  const candles = await fetchHistoricalCandles({ coin, interval, startTime, endTime, testnet });
  const summary = summariseCandles(candles);
  const quality = detectCandleGaps(candles, interval);
  const coverage = candleWindowCoverage(candles, interval, startTime, endTime);

  if (format === 'csv') {
    const csv = candlesToCsv(candles);
    if (out) {
      writeOutputFile(out, csv);
      console.log(`Saved ${candles.length} ${coin} ${interval} candles to ${out}.`);
    } else {
      process.stdout.write(csv);
    }
    return;
  }

  if (format === 'jsonl') {
    const jsonl = toJsonl(candles);
    if (out) {
      writeOutputFile(out, jsonl);
      console.log(`Saved ${candles.length} ${coin} ${interval} candles (JSONL) to ${out}.`);
    } else {
      process.stdout.write(jsonl);
    }
    return;
  }

  if (format === 'json') {
    const payload = JSON.stringify({ network: testnet ? 'testnet' : 'mainnet', coin, interval, summary, quality: { ...quality, ...coverage }, candles }, null, 2) + '\n';
    if (out) {
      writeOutputFile(out, payload);
      console.log(`Saved ${candles.length} ${coin} ${interval} candles (JSON) to ${out}.`);
    } else {
      process.stdout.write(payload);
    }
    return;
  }

  renderCandlesTable(candles, limit, coin, interval, testnet);
  if (candles.length > 0) {
    console.log('');
    console.log(formatGapLine(quality, coverage));
  }
  if (out) {
    writeOutputFile(out, candlesToCsv(candles));
    console.log(`\nExported ${candles.length} rows to ${out}.`);
  }
}

async function runFunding(flags: Map<string, string | boolean>): Promise<void> {
  if (flags.has('coins')) {
    flags.set('kind', 'funding');
    await runBatch(flags);
    return;
  }
  const testnet = getBool(flags, 'testnet') || process.env.HL_TESTNET === 'true';
  const coin = normaliseCoin(getString(flags, 'coin', process.env.HL_DEFAULT_COIN ?? 'BTC')!);
  const format = parseFormat(flags);
  const limit = getNumber(flags, 'limit', 12)!;
  const out = getString(flags, 'out');
  const { startTime, endTime } = resolveTimeRange({
    from: getString(flags, 'from'),
    to: getString(flags, 'to'),
    days: getNumber(flags, 'days', 7),
    hours: getNumber(flags, 'hours'),
  });

  const rows = await fetchHistoricalFunding({ coin, startTime, endTime, testnet });
  const summary = summariseFunding(rows);
  const quality = detectFundingGaps(rows);
  const coverage = fundingWindowCoverage(rows, startTime, endTime);

  if (format === 'csv') {
    const csv = fundingToCsv(rows);
    if (out) {
      writeOutputFile(out, csv);
      console.log(`Saved ${rows.length} ${coin} funding rows to ${out}.`);
    } else {
      process.stdout.write(csv);
    }
    return;
  }

  if (format === 'jsonl') {
    const jsonl = toJsonl(rows);
    if (out) {
      writeOutputFile(out, jsonl);
      console.log(`Saved ${rows.length} ${coin} funding rows (JSONL) to ${out}.`);
    } else {
      process.stdout.write(jsonl);
    }
    return;
  }

  if (format === 'json') {
    const payload = JSON.stringify({ network: testnet ? 'testnet' : 'mainnet', coin, summary, quality: { ...quality, ...coverage }, funding: rows }, null, 2) + '\n';
    if (out) {
      writeOutputFile(out, payload);
      console.log(`Saved ${rows.length} ${coin} funding rows (JSON) to ${out}.`);
    } else {
      process.stdout.write(payload);
    }
    return;
  }

  renderFundingTable(rows, limit, coin, testnet);
  if (rows.length > 0) {
    console.log('');
    console.log(formatGapLine(quality, coverage));
  }
  if (out) {
    writeOutputFile(out, fundingToCsv(rows));
    console.log(`\nExported ${rows.length} rows to ${out}.`);
  }
}

async function runFills(flags: Map<string, string | boolean>): Promise<void> {
  const testnet = getBool(flags, 'testnet') || process.env.HL_TESTNET === 'true';
  const wallet = getString(flags, 'wallet');
  if (!wallet || !isValidWalletAddress(wallet)) {
    throw new Error('Provide a valid public 0x... wallet address via --wallet <0x...>.');
  }
  const format = parseFormat(flags);
  const limit = getNumber(flags, 'limit', 12)!;
  const out = getString(flags, 'out');
  const aggregateByTime = getBool(flags, 'aggregate');
  const { startTime, endTime } = resolveTimeRange({
    from: getString(flags, 'from'),
    to: getString(flags, 'to'),
    days: getNumber(flags, 'days', 7),
    hours: getNumber(flags, 'hours'),
  });

  const fills = await fetchHistoricalFills({
    wallet,
    startTime,
    endTime,
    aggregateByTime,
    testnet,
  });
  const summary = summariseFills(fills);

  if (format === 'csv') {
    const csv = fillsToCsv(fills);
    if (out) {
      writeOutputFile(out, csv);
      console.log(`Saved ${fills.length} fills to ${out}.`);
    } else {
      process.stdout.write(csv);
    }
    return;
  }

  if (format === 'jsonl') {
    const jsonl = toJsonl(fills);
    if (out) {
      writeOutputFile(out, jsonl);
      console.log(`Saved ${fills.length} fills (JSONL) to ${out}.`);
    } else {
      process.stdout.write(jsonl);
    }
    return;
  }

  if (format === 'json') {
    const payload = JSON.stringify({ network: testnet ? 'testnet' : 'mainnet', wallet, summary, fills }, null, 2) + '\n';
    if (out) {
      writeOutputFile(out, payload);
      console.log(`Saved ${fills.length} fills (JSON) to ${out}.`);
    } else {
      process.stdout.write(payload);
    }
    return;
  }

  renderFillsTable(fills, limit, wallet, testnet);
  if (out) {
    writeOutputFile(out, fillsToCsv(fills));
    console.log(`\nExported ${fills.length} fills to ${out}.`);
  }
}

async function runDataset(flags: Map<string, string | boolean>): Promise<void> {
  const testnet = getBool(flags, 'testnet') || process.env.HL_TESTNET === 'true';
  const live = getBool(flags, 'live');
  const format = parseFormat(flags);
  const interval = parseInterval(flags, '1h');
  const coinsRaw = getString(flags, 'coins', 'BTC,ETH,SOL')!;
  const coins = coinsRaw.split(',').map(normaliseCoin);
  const outDir = getString(flags, 'out-dir', './data')!;
  const fileExt = format === 'jsonl' ? 'jsonl' : 'csv';
  const { startTime, endTime } = resolveTimeRange({
    from: getString(flags, 'from'),
    to: getString(flags, 'to'),
    days: getNumber(flags, 'days', 3),
    hours: getNumber(flags, 'hours'),
  });

  const manifest: Array<{
    coin: string;
    candlesCount: number;
    fundingCount: number;
    annualisedFundingAprPct: number;
    candleFile: string;
    fundingFile: string;
    written: boolean;
  }> = [];

  for (const coin of coins) {
    const [candles, funding] = await Promise.all([
      fetchHistoricalCandles({ coin, interval, startTime, endTime, testnet }),
      fetchHistoricalFunding({ coin, startTime, endTime, testnet }),
    ]);
    const fundingSum = summariseFunding(funding);
    const safeCoin = coin.replace(/[^a-zA-Z0-9_-]/g, '_');
    const candleFile = join(outDir, `${safeCoin}_candles_${interval}.${fileExt}`);
    const fundingFile = join(outDir, `${safeCoin}_funding.${fileExt}`);

    if (live) {
      writeOutputFile(candleFile, fileExt === 'jsonl' ? toJsonl(candles) : candlesToCsv(candles));
      writeOutputFile(fundingFile, fileExt === 'jsonl' ? toJsonl(funding) : fundingToCsv(funding));
    }

    manifest.push({
      coin,
      candlesCount: candles.length,
      fundingCount: funding.length,
      annualisedFundingAprPct: Number(fundingSum.annualisedAprPct.toFixed(2)),
      candleFile,
      fundingFile,
      written: live,
    });
  }

  if (format === 'json') {
    console.log(
      JSON.stringify(
        {
          network: testnet ? 'testnet' : 'mainnet',
          mode: live ? 'live' : 'dry-run',
          interval,
          startTime: new Date(startTime).toISOString(),
          endTime: new Date(endTime).toISOString(),
          datasets: manifest,
        },
        null,
        2,
      ),
    );
    return;
  }

  const net = testnet ? 'testnet' : 'mainnet';
  const modeLabel = live ? 'LIVE (files written)' : 'DRY-RUN (pass --live to write files)';
  console.log(`Hyperliquid backtest dataset bundle (${net}, ${interval}, ${modeLabel})`);
  console.log('');
  console.log('Coin    Candles  Funding  Mean APR   Candle target');
  console.log('------  -------  -------  ---------  --------------------------------');
  for (const item of manifest) {
    const apr = `${item.annualisedFundingAprPct.toFixed(2)}%`;
    console.log(
      `${item.coin.padEnd(6)}  ${String(item.candlesCount).padStart(7)}  ${String(item.fundingCount).padStart(7)}  ${apr.padStart(9)}  ${item.candleFile}`,
    );
  }
}

async function runRecord(flags: Map<string, string | boolean>): Promise<void> {
  const testnet = getBool(flags, 'testnet') || process.env.HL_TESTNET === 'true';
  const live = getBool(flags, 'live');
  const format = parseFormat(flags);
  const interval = parseInterval(flags, '1m');
  const coins = (getString(flags, 'coins', 'BTC,ETH')!).split(',').map(normaliseCoin);
  const durationSec = getNumber(flags, 'duration', 10)!;
  const out = getString(flags, 'out');
  const net = testnet ? 'testnet' : 'mainnet';

  if (format !== 'json' && format !== 'jsonl') {
    const modeLabel = live && out ? `LIVE appending to ${out}` : 'DRY-RUN (pass --live --out <file> to append to disk)';
    console.log(`Recording Hyperliquid ${net} candles for ${coins.join(', ')} (${interval}, ${durationSec}s) | ${modeLabel}`);
  }

  if (live && out) {
    mkdirSync(dirname(out), { recursive: true });
  }

  const captured: Candle[] = [];
  const count = await recordLiveCandles({
    coins,
    interval,
    durationSec,
    testnet,
    onCandle: (candle) => {
      captured.push(candle);
      const line = JSON.stringify(candle);
      if (live && out) {
        appendFileSync(out, line + '\n', 'utf8');
      }
      if (format === 'jsonl') {
        console.log(line);
      } else if (format !== 'json') {
        const ts = new Date(candle.t).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
        console.log(
          `${ts}  ${candle.s.padEnd(6)} ${candle.i.padEnd(3)}  O:${candle.o}  H:${candle.h}  L:${candle.l}  C:${candle.c}  V:${candle.v}`,
        );
      }
    },
  });

  if (format === 'json') {
    console.log(
      JSON.stringify(
        {
          network: net,
          mode: live && out ? 'live' : 'dry-run',
          coins,
          interval,
          durationSec,
          capturedCount: count,
          candles: captured,
        },
        null,
        2,
      ),
    );
  } else if (format !== 'jsonl') {
    console.log(`\nCaptured ${count} live candle updates.`);
  }
}

async function runBatch(flags: Map<string, string | boolean>): Promise<void> {
  const testnet = getBool(flags, 'testnet') || process.env.HL_TESTNET === 'true';
  const live = getBool(flags, 'live');
  const kindRaw = (getString(flags, 'kind', 'candles') ?? 'candles').toLowerCase();
  if (kindRaw !== 'candles' && kindRaw !== 'funding') {
    throw new Error('Unsupported --kind "' + kindRaw + '". Choose candles or funding.');
  }
  const kind: BatchKind = kindRaw;
  const interval = parseInterval(flags, '1h');
  const coins = parseCoinList(getString(flags, 'coins', 'BTC,ETH,SOL')!);
  const outDir = getString(flags, 'out-dir', './data')!;
  const combined = getBool(flags, 'combined');
  const summaryOnly = getBool(flags, 'summary');
  const requested = parseFormat(flags);
  const fileFormat: BatchFileFormat = requested === 'table' ? 'csv' : requested;
  const { startTime, endTime } = resolveTimeRange({
    from: getString(flags, 'from'),
    to: getString(flags, 'to'),
    days: getNumber(flags, 'days', 7),
    hours: getNumber(flags, 'hours'),
  });

  const result = await runBatchDownload({
    kind,
    coins,
    interval,
    startTime,
    endTime,
    testnet,
    format: fileFormat,
    outDir,
    write: live,
    combined,
  });

  if (requested === 'json') {
    console.log(JSON.stringify(result, null, 2));
  } else if (requested === 'csv' && summaryOnly) {
    process.stdout.write(batchSummaryToCsv(result));
  } else if (requested === 'jsonl' && summaryOnly) {
    process.stdout.write(result.coins.map((c) => JSON.stringify(c)).join('\n') + '\n');
  } else {
    process.stdout.write(renderBatchTable(result));
  }

  if (result.coins.some((c) => c.error)) {
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const { command, flags, positionals } = parseArgs(process.argv);
  if (command === 'help' || getBool(flags, 'help')) {
    printHelp();
    return;
  }

  switch (command) {
    case 'candles':
      await runCandles(flags);
      break;
    case 'funding':
      await runFunding(flags);
      break;
    case 'fills':
      await runFills(flags);
      break;
    case 'dataset':
      await runDataset(flags);
      break;
    case 'record':
      await runRecord(flags);
      break;
    case 'sync':
      await runSyncCli(flags);
      break;
    case 'export':
      runExportCli(flags);
      break;
    case 'sqlite':
      runSqliteCli(flags, positionals);
      break;
    case 'diff':
    case 'merge':
      runMergeCli(command, flags, positionals);
      break;
    case 'align':
      runAlignCli(flags, positionals);
      break;
    case 'join-funding':
      runFundingJoinCli(flags, positionals);
      break;
    case 'serve':
      await runServeCli(flags, positionals);
      break;
    case 'seasonality':
      runSeasonalityCli(flags, positionals);
      break;
    case 'portfolio':
      await runAccountsCli('portfolio', flags);
      break;
    case 'funding-payments':
    case 'twaps':
    case 'twap-fills':
      await runAccountsCli(command, flags);
      break;
    case 'ledger':
      await runAccountsCli('ledger', flags);
      break;
    case 'batch':
      await runBatch(flags);
      break;
    default:
      throw new Error(`Unknown command "${command}". Run with --help to see available commands.`);
  }
}

function isCliEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return entry.endsWith('cli.js') || entry.endsWith('cli.ts');
  }
}
if (isCliEntrypoint()) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${message}`);
    process.exitCode = 1;
  });
}
