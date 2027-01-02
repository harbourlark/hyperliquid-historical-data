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
| `batch` | Download candles or hourly funding for several coins in one run, with per-coin files, an optional combined file, and a per-coin gap and coverage table (dry-run by default; `--live` writes files) | REST (`getCandles`, `getFundingHistory`) |
| `sync` | Create or incrementally update persistent candle and funding archives (dry-run by default; `--live` writes files) | REST (`getCandles`, `getFundingHistory`) |
| `export` | Export, filter and resample saved archives without network access | Offline |
| `sqlite` | Import candle and funding archives into SQLite and run read-only SQL queries | Offline |
| `join-funding` | Combine saved candle and funding archives into one dataset, with funding coverage and cumulative rates | Offline |
| `serve` | Serve saved archives and combined candle and funding data through a local read-only REST API | Offline |
| `portfolio` | Download account value and PnL history for one or more public wallets, with value changes and PnL drawdown | REST (`getPortfolio`) |
| `ledger` | Download paginated deposits, withdrawals, transfers, liquidations and vault events for one or more public wallets | REST (`getUserNonFundingLedgerUpdates`) |
| `funding-payments` | Download funding paid and received by public wallets | REST (`getUserFundingHistory`) |
| `twaps` | Download TWAP order history and execution progress | REST (`getTwapHistory`) |
| `twap-fills` | Download individual TWAP fills | REST (`getUserTwapSliceFillsByTime`) |

## Quick start

From npm, with Node.js 20 or newer:

```bash
# Run without installing
npx --yes hyperliquid-historical-data --help

# Or install globally, which adds the hl-data command
npm install -g hyperliquid-historical-data
hl-data --help
```

Or from a clone of this repository:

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

Every `candles` run ends with a data-quality line that counts missing candle intervals and gaps. Hyperliquid keeps roughly the most recent 5,000 candles for each interval, so a long lookback returns the retained history and the quality line reports how many requested intervals come before the first row:

```text
$ node dist/cli.js candles --coin ETH --interval 1h --days 400 --limit 3
Hyperliquid historical candles (mainnet, ETH 1h, 5000 candles)
Range: 2026-05-28T02:00:00.000Z to 2026-12-22T09:00:00.000Z  |  High: 2,809.50  |  Low: 1,243.30  |  Change: -26.87%  |  Volume: 106,323,062.26

Open time (UTC)       Open        High         Low       Close       Volume  Trades
--------------------  ----------  ----------  ----------  ----------  ----------  ------
2026-12-22 07:00:00Z    1,454.70    1,455.60    1,446.40    1,452.40    9,380.68    4009
2026-12-22 08:00:00Z    1,452.30    1,477.50    1,447.60    1,474.50   19,382.66    7532
2026-12-22 09:00:00Z    1,474.60    1,478.20    1,472.90    1,476.40    2,708.72    1794

Quality: 0 missing intervals in 0 gaps  |  coverage 100.00%  |  4600 requested intervals before the first row
```

### 2. Download historical funding rates

```bash
# 14 days of hourly BTC funding rates with mean rate and annualised APR
node dist/cli.js funding --coin BTC --days 14 --limit 10

# Export SOL funding history to CSV
node dist/cli.js funding --coin SOL --days 30 --format csv --out ./data/sol-funding.csv
```

The funding summary shows the mean, median, minimum, and maximum hourly rate with annualised APR, plus how many hours funding was positive or negative. The last line is the data-quality check, which counts missing hourly samples:

```text
$ node dist/cli.js funding --coin BTC --days 30 --limit 5
Hyperliquid funding history (mainnet, BTC, 720 hourly samples)
Mean hourly: 0.00072%  |  Annualised APR: 6.34%  |  Cumulative: 0.5210%
Min hourly: -0.00291% (-25.50% APR)  |  Max hourly: 0.00125% (10.95% APR)  |  Median hourly: 0.00125%  |  Positive: 574  |  Negative: 146

Time (UTC)            Rate (%)     Rate (bps)  Annualised APR  Premium (%)
--------------------  -----------  ----------  --------------  -----------
2026-12-22 05:00:00Z     0.00125%      0.1250          10.95%    -0.02125%
2026-12-22 06:00:00Z     0.00125%      0.1250          10.95%    -0.03870%
2026-12-22 07:00:00Z     0.00007%      0.0066           0.58%    -0.04947%
2026-12-22 08:00:00Z    -0.00033%     -0.0325          -2.85%    -0.05260%
2026-12-22 09:00:00Z     0.00125%      0.1250          10.95%    -0.03649%

Quality: 0 missing intervals in 0 gaps  |  coverage 100.00%
```

### Download account value history and ledger events

```bash
# Weekly account value and PnL for one wallet
node dist/cli.js portfolio --wallet 0x7b7f72a28fe109fa703eeed7984f2a8a68fedee2 --period week

# Compare account summaries for several wallets
node dist/cli.js portfolio --wallet 0xWalletA,0xWalletB --period day,month --summary

# Export perpetual account history and filter its time range
node dist/cli.js portfolio --wallet 0xWalletA --period perpAllTime --from 2026-12-01 --format csv --out ./data/portfolio.csv

# Download deposits and withdrawals
node dist/cli.js ledger --wallet 0xWalletA --days 30 --types deposit,withdraw --format csv --out ./data/transfers.csv

# Summarise spot transfers by wallet and token
node dist/cli.js ledger --wallet 0xWalletA,0xWalletB --days 30 --types spotTransfer --tokens HYPE,USDC --summary
```

Portfolio periods are `day`, `week`, `month`, `allTime`, their `perp` equivalents (`perpDay`, `perpWeek`, `perpMonth`, `perpAllTime`), or `all`. The summary reports the change in account value and PnL across the returned points. `maxDrawdown` is the largest decline in PnL from a previous peak, expressed as an amount. `volume` is the trading volume of the entire period returned by Hyperliquid, even when time filters are applied.

Ledger amounts are unsigned values reported by Hyperliquid, except that `source` and `destination` identify the parties when available. Liquidation amounts are the liquidated position value when reported. Summaries group events separately by wallet, event type and token. If pagination reaches `--max-pages`, the command writes the partial result, prints a warning and exits with status 1. These commands do not overwrite existing output files.

### Download wallet funding payments and TWAP history

Download the funding that a public wallet actually paid or received, and its time-weighted average price (TWAP) orders and fills. Replace the example address with a public wallet address.

```bash
node dist/cli.js funding-payments --wallet 0xYOUR_PUBLIC_WALLET --days 30 --daily --format csv --out ./data/funding-payments.csv
node dist/cli.js twaps --wallet 0xYOUR_PUBLIC_WALLET --days 7 --coins BTC,ETH --status finished --format json
node dist/cli.js twap-fills --wallet 0xYOUR_PUBLIC_WALLET --days 7 --twap-id 3316096 --format jsonl
```

Negative funding payments were paid by the wallet; positive payments were received. Use `--summary` to group by wallet and coin, or `--daily` to group by UTC day. The default range is seven days. Funding payments and TWAP fills are downloaded in pages. `twaps` filters the recent TWAP history that Hyperliquid retains, using the time of each status update.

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

### 6. Batch download candles or funding for several coins

`batch` downloads one data type across a list of coins, deduplicates rows by timestamp, checks each series for gaps, and prints a per-coin summary. Like `dataset`, it previews the result in dry-run mode first. Pass `--live` to write one file per coin to `--out-dir`, and add `--combined` to also write a single file containing every coin, which loads straight into DuckDB, Polars, pandas, or a Node backtester.

```bash
# Preview 30 days of 1h candles for four coins
node dist/cli.js batch --coins BTC,ETH,SOL,HYPE --interval 1h --days 30

# Write 15m candles as JSONL, one file per coin plus a combined file
node dist/cli.js batch --coins BTC,ETH,SOL --interval 15m --days 7 --format jsonl --combined --out-dir ./data --live

# 90 days of hourly funding for four coins as CSV, with a combined file
node dist/cli.js batch --kind funding --coins BTC,ETH,SOL,HYPE --days 90 --format csv --combined --out-dir ./data --live

# candles --coins and funding --coins run the same batch download
node dist/cli.js funding --coins BTC,ETH,SOL,HYPE --days 90 --format csv --combined --out-dir ./data --live

# Print the per-coin summary as CSV for a spreadsheet or notebook
node dist/cli.js batch --kind funding --coins BTC,ETH,SOL --days 30 --format csv --summary
```

Batch flags: `--kind candles|funding` (default `candles`), `--coins`, `--interval`, `--days`, `--hours`, `--from`, `--to`, `--format csv|json|jsonl` (sets the file format, default `csv`), `--out-dir` (default `./data`), `--combined`, `--summary`, `--live`, `--testnet`, and `--json` for a structured summary.

Example output from Hyperliquid mainnet:

```text
$ node dist/cli.js batch --coins BTC,ETH,SOL,HYPE --interval 1h --days 30
Hyperliquid batch candles 1h download (mainnet, DRY-RUN (pass --live to write files))
Window: 2026-11-22T09:26:32.144Z to 2026-12-22T09:26:32.144Z  |  Format: csv

Coin      Rows  First (UTC)       Last (UTC)        Missing  Gaps  Coverage    Change  File
-------------------------------------------------------------------------------------------
BTC        720  2026-11-22 10:00  2026-12-22 09:00        0     0   100.00%   -25.33%  data/BTC_candles_1h.csv
ETH        720  2026-11-22 10:00  2026-12-22 09:00        0     0   100.00%   -13.95%  data/ETH_candles_1h.csv
SOL        720  2026-11-22 10:00  2026-12-22 09:00        0     0   100.00%   -18.35%  data/SOL_candles_1h.csv
HYPE       720  2026-11-22 10:00  2026-12-22 09:00        0     0   100.00%     5.45%  data/HYPE_candles_1h.csv

Total rows: 2880 across 4 coins

$ node dist/cli.js batch --coins BTC,ETH,SOL --interval 15m --days 7 --format jsonl --combined --out-dir ./data --live
Hyperliquid batch candles 15m download (mainnet, LIVE (files written))
Window: 2026-12-15T09:26:37.677Z to 2026-12-22T09:26:37.677Z  |  Format: jsonl

Coin      Rows  First (UTC)       Last (UTC)        Missing  Gaps  Coverage    Change  File
-------------------------------------------------------------------------------------------
BTC        672  2026-12-15 09:30  2026-12-22 09:15        0     0   100.00%     2.14%  data/BTC_candles_15m.jsonl
ETH        672  2026-12-15 09:30  2026-12-22 09:15        0     0   100.00%     7.58%  data/ETH_candles_15m.jsonl
SOL        672  2026-12-15 09:30  2026-12-22 09:15        0     0   100.00%     3.69%  data/SOL_candles_15m.jsonl

Total rows: 2016 across 3 coins
Combined file: data/all_candles_15m.jsonl

$ node dist/cli.js funding --coins BTC,ETH,SOL,HYPE --days 90 --format csv --combined --out-dir ./data --live
Hyperliquid batch hourly funding download (mainnet, LIVE (files written))
Window: 2026-09-23T09:26:41.733Z to 2026-12-22T09:26:41.733Z  |  Format: csv

Coin      Rows  First (UTC)       Last (UTC)        Missing  Gaps  Coverage  Mean APR  File
-------------------------------------------------------------------------------------------
BTC       2160  2026-09-23 10:00  2026-12-22 09:00        0     0   100.00%     7.76%  data/BTC_funding.csv
ETH       2160  2026-09-23 10:00  2026-12-22 09:00        0     0   100.00%     6.53%  data/ETH_funding.csv
SOL       2160  2026-09-23 10:00  2026-12-22 09:00        0     0   100.00%     5.01%  data/SOL_funding.csv
HYPE      2160  2026-09-23 10:00  2026-12-22 09:00        0     0   100.00%     9.90%  data/HYPE_funding.csv

Total rows: 8640 across 4 coins
Combined file: data/all_funding.csv

$ node dist/cli.js batch --kind funding --coins BTC,ETH,SOL --days 30 --format csv --summary
coin,kind,rows,first_time,last_time,missing_intervals,gaps,coverage_pct,missing_before,missing_after,change_pct,mean_apr_pct,min_apr_pct,max_apr_pct,file
BTC,funding,720,2026-11-22T10:00:00.006Z,2026-12-22T09:00:00.016Z,0,0,100,0,0,,6.34,-25.5,10.95,data/BTC_funding.csv
ETH,funding,720,2026-11-22T10:00:00.006Z,2026-12-22T09:00:00.016Z,0,0,100,0,0,,6.48,-17.98,10.95,data/ETH_funding.csv
SOL,funding,720,2026-11-22T10:00:00.006Z,2026-12-22T09:00:00.016Z,0,0,100,0,0,,4.42,-32.22,10.95,data/SOL_funding.csv
```

### 7. Maintain an incremental archive

Hyperliquid retains only the most recent 5,000 candles or so for each interval. Run `sync` regularly, for example from cron, to build a longer local history. The first run downloads the requested range (7 days by default). Later runs fetch from the last stored row, refresh that row in case the candle was still open, and keep all older saved rows.

These commands are available when building from this repository:

```bash
# Preview the initial download without writing files
node dist/cli.js sync --coins BTC,ETH --interval 1m --days 3

# Create or update the archives and write CSV copies
node dist/cli.js sync --coins BTC,ETH --interval 1m --days 3 --csv --live

# Repeat later: fetch only the latest candle and newer rows
node dist/cli.js sync --coins BTC,ETH --interval 1m --csv --live

# Extend an existing archive further into the past
node dist/cli.js sync --coin BTC --interval 1h --from 2026-12-01T00:00:00Z --live

# Maintain hourly funding history and retry missing internal intervals
node dist/cli.js sync --kind funding --coins BTC,ETH --days 90 --repair-gaps --live
```

Archives are stored in `./data/archives` by default (change with `--out-dir`). Each coin, network and data type has its own JSON archive, and candle archives are also separate for each interval. Use the same `--coin` or `--coins`, `--kind`, `--interval` and network on each run.

- `--from`, `--days` or `--hours`: sets the initial range. On an existing archive, an earlier start downloads the missing earlier data. Use only one of these flags. Omit these flags in scheduled runs.
- `--closed-only`: stores only completed candles. Enabling it also removes any unfinished candle already stored in that archive.
- `--repair-gaps`: requests internal gaps again. Older candle gaps may no longer be recoverable from Hyperliquid.
- `--csv`: also writes a CSV copy next to each archive. Pass it on every run, or use `export`, to keep a current CSV.
- `--json`: prints a structured summary. Without `--live`, sync writes nothing.

Each archive is replaced atomically, and a lock prevents two live syncs from writing the same archive at once. If a download fails or the existing archive is invalid, that archive is left unchanged and the command exits with a non-zero status. Other coins in the same run are still processed. If a process is forcibly stopped, remove its `.lock` file only after confirming that it is no longer running.

### 8. Export and resample saved archives offline

```bash
# Export the whole archive as CSV to standard output
node dist/cli.js export --file ./data/archives/BTC_mainnet_candles_1m.archive.json

# Aggregate one-minute candles into hourly candles
node dist/cli.js export --file ./data/archives/BTC_mainnet_candles_1m.archive.json --resample 1h --out ./data/btc-1h.csv

# Export a selected date range as JSONL
node dist/cli.js export --file ./data/archives/BTC_mainnet_funding.archive.json --from 2026-12-01 --to 2026-12-08 --format jsonl
```

`export` supports `csv` (default), `json` and `jsonl`. `--from` and `--to` are inclusive. Resampling uses UTC boundaries and requires a larger interval made up of a whole number of source intervals. Periods with missing source candles, and periods still open when the archive was last synchronised, are omitted by default; add `--include-incomplete` to retain them.

### 9. Align several candle archives offline

Combine two or more saved candle archives into one table with a column for each market. Put the file paths before the flags.

```bash
# Keep only timestamps present in every archive
node dist/cli.js align ./data/archives/BTC_mainnet_candles_1h.archive.json ./data/archives/ETH_mainnet_candles_1h.archive.json --out ./data/closes.csv

# Combine different intervals into four-hour candles
node dist/cli.js align ./data/archives/BTC_mainnet_candles_1h.archive.json ./data/archives/ETH_mainnet_candles_15m.archive.json --resample 4h --join outer --format json
```

All archives must come from the same network and different markets. Archives with different candle intervals need `--resample`, which outputs complete periods only. `--join inner` (the default) keeps timestamps present in every archive. `--join outer` keeps every timestamp and leaves missing values empty in CSV or `null` in JSON and JSONL. The default field is closing price; use `--field` to choose `open`, `high`, `low`, `close` or `volume`. Candles that were still open when their archive was saved are excluded unless `--include-open` is set. `--from` and `--to` are inclusive.

Library callers can use `alignCandleArchives()` with archives loaded by `readArchive()`, then convert the result with `alignedToCsv()`.

### 10. Import archives into SQLite and run SQL queries

Combine saved candle and funding archives into one SQLite database without network access. SQLite support uses the built-in ~node:sqlite~ module and requires Node.js 22.13 or later. Other commands continue to support Node.js 20.

~~~bash

### 11. Compare historical candles by hour, weekday or month

Group a saved candle archive by the UTC hour, weekday or month in which each candle opened. This command works offline and does not require an API key.

```bash
node dist/cli.js seasonality ./data/archives/BTC_mainnet_candles_1h.archive.json --by hour --out ./data/btc-hours.csv
node dist/cli.js seasonality ./data/archives/BTC_mainnet_candles_1h.archive.json --by weekday --format json
```

`--by` accepts `hour` (default), `weekday` or `month`. Hourly grouping requires candles of one hour or less; weekday grouping requires daily candles or shorter. Each group reports the number of candles, average and median open-to-close return, average high-to-low range, percentage of positive candles, volume and number of trades. Groups without candles are omitted. Candles that were still open when the archive was saved are excluded unless `--include-open` is set, in which case the archive path must come first. `--from` and `--to` are inclusive. Output is `csv`, `json` or `jsonl`.

Library callers can pass an archive from `readArchive()` to `analyseSeasonality()` and convert the result with `seasonalityToCsv()`.

# Preview the archives in a directory without writing a database
node dist/cli.js sqlite import ./data/archives --db ./data/market.sqlite --dry-run

# Import an entire directory or selected archive files
node dist/cli.js sqlite import ./data/archives --db ./data/market.sqlite

# List stored series
node dist/cli.js sqlite list --db ./data/market.sqlite --format csv

# Query numeric candle values with bound parameters
node dist/cli.js sqlite query --db ./data/market.sqlite --sql "SELECT coin, open_time_utc, close, volume FROM candle_values WHERE network = ? AND coin = ? ORDER BY open_time DESC" --params '["mainnet","BTC"]' --limit 20 --format csv
~~~

Imports run in a single transaction. Repeating an import inserts new rows and updates changed rows, while retaining existing data from other intervals, coins and networks. Mainnet and Testnet data remain separate. The command refuses to modify unrelated existing SQLite databases. Directory imports read the files ending in ~.archive.json~ directly inside that directory and can be combined with individual archive paths.

| Table or view | Contents |
| --- | --- |
| ~candles~ | Candle data keyed by ~network~, ~coin~, ~interval~ and ~open_time~, preserving original decimal strings |
| ~funding~ | Funding data keyed by ~network~, ~coin~ and ~time~, preserving original decimal strings |
| ~candle_values~ | Numeric candle values and a UTC timestamp for calculations |
| ~funding_values~ | Numeric funding rates and premiums and a UTC timestamp for calcThe archive's open candles are imported as saved. Later imports replace those rows when the archive contains updated candles.

Queries open the database in read-only mode. Output formats are `json` (default), `jsonl` and `csv`. Queries return at most 1,000 rows by default; increase `--limit` to a maximum of 100,000. A warning is written to standard error if more rows are available.

```ts
import { readArchive, importArchivesToSqlite, querySqlite } from 'hyperliquid-historical-data';

const archive = readArchive('./data/archives/BTC_mainnet_candles_1h.archive.json');
importArchivesToSqlite('./data/market.sqlite', [archive]);
console.log(querySqlite('./data/market.sqlite', 'SELECT COUNT(*) AS rows FROM candles').rows);
```

See [Siebly](https://siebly.io/) and [Siebly documentation](https://docs.siebly.com/hyperliquid/) for the Hyperliquid SDK used to download the data.

### 12. Join historical candles and funding rates offline

Combine a candle archive and a funding archive for the same coin and network into one dataset:

~~~bash
node dist/cli.js join-funding ./data/archives/BTC_mainnet_candles_15m.archive.json ./data/archives/BTC_mainnet_funding.archive.json --resample 4h --out ./data/btc-candles-funding.csv

node dist/cli.js join-funding ./data/archives/BTC_mainnet_candles_1h.archive.json ./data/archives/BTC_mainnet_funding.archive.json --require-complete --format json
~~~

Each hourly funding record is assigned to its nearest UTC hour and then to the candle containing that hour. A record at the start of an hour belongs to the candle opening at that time. Each output row includes the number of funding records, the number missing, the sum and average of the recorded rates, and a running cumulative sum across the exported rows. If a candle expects funding records but none are present, its funding sum is empty in CSV and null in JSON. Partial data uses the available records and sets `funding_complete` to false. Candles with no funding settlement expected have a sum of zero.

`last_funding_rate` and `last_premium` contain the latest values recorded by the candle's closing time, including values from before a filtered date range. This also supplies funding values for candles shorter than one hour. Rates are decimal fractions, so `0.0001` means 0.01%.

`--from` and `--to` filter output candles by opening time and are inclusive. Open candles are excluded unless `--include-open` is set. Resampling omits incomplete periods, except for the current period when `--include-open` is set. Put archive paths before boolean flags. `--require-complete` drops candles with missing funding records. Output formats are `csv` (default), `json` and `jsonl`.

~~~ts
import { readArchive, joinCandlesWithFunding } from 'hyperliquid-historical-data';

const data = joinCandlesWithFunding(
  readArchive('./data/archives/BTC_mainnet_candles_1h.archive.json'),
  readArchive('./data/archives/BTC_mainnet_funding.archive.json'),
);
console.log(data.rows);
~~~

### 13. Serve saved historical data through a local REST API

~~~bash
node dist/cli.js serve ./data/archives --port 8787
~~~

The server listens on `127.0.0.1` and provides read-only access without making exchange API requests. It reads `*.archive.json` files directly inside the directory and picks up changes made by `sync`. Stop it with Ctrl+C.

~~~bash
curl http://127.0.0.1:8787/archives
curl 'http://127.0.0.1:8787/data?coin=BTC&interval=15m&resample=1h&limit=100'
curl 'http://127.0.0.1:8787/data?coin=BTC&kind=funding&order=desc&format=csv'
curl 'http://127.0.0.1:8787/candles-funding?coin=BTC&interval=1h&limit=100&offset=100'
curl 'http://127.0.0.1:8787/data?coin=BTC&interval=15m&network=testnet&format=jsonl'
~~~

`/archives` lists available archives and their `/archives/:id` URLs. `/data` selects candles (default) or funding using `coin`, `kind`, `interval` (default `1h` for candles) and `network` (default `mainnet`). `/candles-funding` returns the combined dataset and also accepts `requireComplete=true`. If several files contain the same series, these selection endpoints return HTTP 409; use the individual archive URL to read one of them.

Data endpoints accept inclusive `from` and `to` timestamps, `limit` (default 100, maximum 10,000), `offset`, `order=asc|desc` and `format=json|jsonl|csv`. JSON responses include `nextOffset`, which is null when there are no more rows. Candle endpoints accept `resample` and `includeOpen=true`. Open candles and incomplete resampled periods follow the same rules as `join-funding`.

To allow a browser application hosted elsewhere to read the API, pass its origin, for example `--cors-origin http://localhost:3000`. Multiple origins can be separated by commas. Library users can create the same Node.js server with `createArchiveServer('./data/archives')` and listen on a local address.

### 14. Compare and merge saved archives offline

Compare an earlier archive with a later copy of the same series. The first file is the baseline.

```bash
node dist/cli.js diff ./data/btc-before.archive.json ./data/btc-after.archive.json
node dist/cli.js diff ./data/btc-before.archive.json ./data/btc-after.archive.json --format csv --out ./data/btc-diff.csv
node dist/cli.js diff ./data/btc-before.archive.json ./data/btc-after.archive.json --summary --exit-code
```

`diff` lists added and removed rows and the changed fields of rows with matching timestamps. It supports candle and funding archives stored as JSON. `--exit-code` exits with code 1 when the archives differ.

Merge archives downloaded for different date ranges to keep a longer history of one market:

```bash
# Preview the merge without writing files
node dist/cli.js merge ./data/btc-before.archive.json ./data/btc-after.archive.json

# Write a new archive
node dist/cli.js merge ./data/btc-before.archive.json ./data/btc-after.archive.json --out ./data/btc-merged.archive.json
```

The input archives must have the same kind, network, coin and candle interval. The merged file uses the same archive format, so the other archive commands, including `export` and `align`, can read it. The command reports the number of rows, resolved conflicts and remaining gaps.

Identical overlapping rows are saved once. If a candle was open in one archive and closed in another, `merge` keeps the closed version. Candles that were open in every archive containing them are excluded unless you pass `--include-open`. With that option, the merged archive's `updatedAt` is set early enough to keep those candles marked as open, which can also mark later candles as open.

If two closed candles or two funding rows differ at the same timestamp, the command stops and writes nothing. Use `--on-conflict latest` or `--on-conflict oldest` to choose the row from the archive with the latest or earliest `updatedAt`. When archive timestamps are equal, the later input wins for `latest` and the earlier input wins for `oldest`.

`merge` never overwrites an input archive. To replace another existing output file, add `--overwrite`.

Library callers can use `diffArchives()` and `mergeArchives()` with archives loaded by `readArchive()`.

## Programmatic usage

Import the paginated fetchers and CSV formatters directly in your own TypeScript backtesting or research scripts:

```ts
import {
  fetchHistoricalCandles,
  fetchHistoricalFunding,
  candlesToCsv,
  detectCandleGaps,
  summariseFunding,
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
console.log(`Missing candle intervals: ${detectCandleGaps(candles, '1h').missing}`);
console.log(`Mean funding APR: ${summariseFunding(funding).annualisedAprPct.toFixed(2)}%`);
console.log(candlesToCsv(candles).slice(0, 240));
```


To maintain the same archive from TypeScript:

```ts
import { readArchive, resampleCandles, syncArchives } from 'hyperliquid-historical-data';

const now = Date.now();
const result = await syncArchives({
  coins: ['BTC', 'ETH'],
  kind: 'candles',
  interval: '15m',
  startTime: now - 3 * 86_400_000,
  endTime: now,
  outDir: './data/archives',
  write: true,
  closedOnly: true,
});

for (const item of result.coins) {
  if (item.error) {
    console.error(item.coin, item.error);
    continue;
  }
  const archive = readArchive(item.file);
  if (archive.kind === 'candles') {
    const hourly = resampleCandles(archive.rows, archive.interval, '1h');
    console.log(item.coin, hourly.candles.length);
  }
}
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
