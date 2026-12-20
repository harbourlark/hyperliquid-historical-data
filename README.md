# Hyperliquid Historical Data CLI

![Hyperliquid historical data CLI terminal demo](https://raw.githubusercontent.com/harbourlark/hyperliquid-historical-data/main/assets/demo.gif)

Download Hyperliquid historical OHLCV candles, hourly funding rate history, public wallet trade fills, and live WebSocket candle streams to CSV, JSON, or JSONL in TypeScript. Built on [`@siebly/hyperliquid-api`](https://www.npmjs.com/package/@siebly/hyperliquid-api), the leading community maintained open-source SDK for Hyperliquid ([Hyperliquid TypeScript SDK docs](https://docs.siebly.com/hyperliquid/)).

No API key or private key is required. Every command reads public Hyperliquid mainnet or testnet (`--testnet`) market and wallet data directly.

## Commands

| Command | Purpose | Transport |
| --- | --- | --- |
| `candles` | Download paginated historical OHLCV candles for any Hyperliquid perpetual or spot coin | REST (`getCandles`) |
| `funding` | Download historical hourly funding rates, basis premiums, and annualised APR series | REST (`getFundingHistory`) |
| `fills` | Download historical trade fills, notional volume, fees, and realised PnL for any public `0x...` wallet | REST (`getUserFillsByTime`) |
| `dataset` | Bundle multi-coin OHLCV candles and funding history for backtesting (dry-run by default; `--live` writes files) | REST (`getCandles`, `getFundingHistory`) |
| `record` | Stream live WebSocket candles for one or more coins (dry-run by default; `--live --out <file>` appends JSONL) | WebSocket (`candle`) |

## Quick start

```bash
git clone https://github.com/harbourlark/hyperliquid-historical-data.git
cd hyperliquid-historical-data
npm install
npm run build
```

### 1. Download historical OHLCV candles

```bash
# Terminal summary and latest rows for BTC 1h candles over the last 3 days
node dist/cli.js candles --coin BTC --interval 1h --days 3

# Export 30 days of ETH 15m candles to CSV for backtesting
node dist/cli.js candles --coin ETH --interval 15m --days 30 --format csv --out ./data/eth-15m.csv

# Query Hyperliquid testnet in JSON format
node dist/cli.js candles --coin BTC --interval 1h --hours 12 --testnet --json
```

Supported intervals: `1m`, `3m`, `5m`, `15m`, `30m`, `1h`, `2h`, `4h`, `8h`, `12h`, `1d`, `3d`, `1w`, `1M`.

### 2. Download historical funding rates

```bash
# 14 days of hourly BTC funding rates with mean rate and annualised APR
node dist/cli.js funding --coin BTC --days 14 --limit 10

# Export SOL funding history to CSV
node dist/cli.js funding --coin SOL --days 30 --format csv --out ./data/sol-funding.csv
```

### 3. Export public wallet trade history

Hyperliquid exposes every wallet's fill history publicly, so you can export any `0x...` address to CSV or JSONL:

```bash
node dist/cli.js fills --wallet 0x7fdafde5cfb5465924316eced2d3715494c517d1 --days 7 --limit 10
node dist/cli.js fills --wallet 0x7fdafde5cfb5465924316eced2d3715494c517d1 --days 30 --format csv --out ./data/fills.csv
```

### 4. Build a multi-coin backtest dataset

`dataset` runs in dry-run mode by default so you can inspect candle counts, funding samples, and target paths before writing files. Pass `--live` to write CSV or JSONL files to `--out-dir`:

```bash
# Dry-run preview (no files written)
node dist/cli.js dataset --coins BTC,ETH,SOL --interval 1h --days 7 --out-dir ./data

# Write CSV files for all coins
node dist/cli.js dataset --coins BTC,ETH,SOL --interval 1h --days 7 --out-dir ./data --live
```

### 5. Record live WebSocket candles

`record` subscribes to the Hyperliquid `candle` WebSocket channel via `WebsocketClient` (`connectionTimeout: 10_000`). It runs in dry-run mode by default and appends NDJSON lines when both `--live` and `--out` are supplied:

```bash
# Dry-run live stream for 10 seconds
node dist/cli.js record --coins BTC,ETH --interval 1m --duration 10

# Append live candle updates to JSONL
node dist/cli.js record --coins BTC,ETH --interval 1m --duration 60 --live --out ./data/live-candles.jsonl
```

## Programmatic usage

Import the paginated fetchers and CSV formatters directly in your own TypeScript backtesting or research scripts:

```ts
import {
  fetchHistoricalCandles,
  fetchHistoricalFunding,
  candlesToCsv,
} from 'hyperliquid-historical-data';

const endTime = Date.now();
const startTime = endTime - 7 * 86_400_000;

const candles = await fetchHistoricalCandles({
  coin: 'BTC',
  interval: '1h',
  startTime,
  endTime,
});

const funding = await fetchHistoricalFunding({
  coin: 'BTC',
  startTime,
  endTime,
});

console.log(`Fetched ${candles.length} candles and ${funding.length} funding rows.`);
console.log(candlesToCsv(candles).slice(0, 240));
```

## Development

```bash
npm run typecheck
npm test
npm run build
```

## Resources

- [Hyperliquid TypeScript SDK docs](https://docs.siebly.com/hyperliquid/)
- [`@siebly/hyperliquid-api` on npm](https://www.npmjs.com/package/@siebly/hyperliquid-api)
- [Siebly SDKs](https://siebly.com/) and [siebly.io](https://siebly.io/)

## Licence

MIT
