export {
  createRestClient,
  createWsClient,
  fetchHistoricalCandles,
  fetchHistoricalFunding,
  fetchHistoricalFills,
  recordLiveCandles,
  CANDLE_PAGE_SIZE,
  FUNDING_PAGE_SIZE,
  type ClientOptions,
  type CandleSource,
  type FundingSource,
  type FetchCandlesOptions,
  type FetchFundingOptions,
  type FetchFillsOptions,
  type RecordCandlesOptions,
} from './fetchers.js';

export {
  INTERVAL_MS,
  isSupportedInterval,
  parseTimestampMs,
  resolveTimeRange,
  normaliseCoin,
  parseCoinList,
  safeCoinFileName,
  isValidWalletAddress,
  dedupeAndSortCandles,
  dedupeAndSortFunding,
  dedupeAndSortFills,
  candlesToCsv,
  fundingToCsv,
  fillsToCsv,
  toJsonl,
  summariseCandles,
  summariseFunding,
  summariseFills,
  type SupportedInterval,
  type OutputFormat,
  type CandleSummary,
  type FundingSummary,
  type FillSummary,
} from './utils.js';

export {
  detectGaps,
  detectCandleGaps,
  detectFundingGaps,
  intervalBucketing,
  windowCoverage,
  candleWindowCoverage,
  fundingWindowCoverage,
  formatGapLine,
  type GapRange,
  type GapReport,
  type WindowCoverage,
} from './quality.js';

export {
  runBatchDownload,
  renderBatchTable,
  batchSummaryToCsv,
  batchFileName,
  combinedFileName,
  serialiseRows,
  combineCsv,
  combineJsonl,
  type BatchKind,
  type BatchFileFormat,
  type BatchOptions,
  type BatchCoinResult,
  type BatchResult,
} from './batch.js';

export {
  syncArchives,
  readArchive,
  archiveFileName,
  archiveToCsv,
  renderSyncTable,
  type HistoricalArchive,
  type CandleArchive,
  type FundingArchive,
  type ArchiveKind,
  type SyncOptions,
  type SyncRange,
  type SyncCoinResult,
  type SyncResult,
} from './archive.js';

export { resampleCandles, type ResampleResult } from './resample.js';
export * from './accounts.js';
export * from './wallet-activity.js';
export { alignCandleArchives, alignedToCsv, type AlignOptions, type AlignedRow, type AlignResult } from './align.js';
export { importArchivesToSqlite, listSqliteSeries, querySqlite, type SqliteImportResult, type SqliteRow } from './sqlite.js';
export { analyseSeasonality, seasonalityToCsv, type SeasonalityGroup, type SeasonalityOptions, type SeasonalityResult, type SeasonalityRow } from './seasonality.js';
export { joinCandlesWithFunding, joinedFundingToCsv, type FundingJoinOptions, type FundingJoinResult, type FundingJoinRow } from './funding-join.js';
export { createArchiveServer, type ArchiveServerOptions } from './serve.js';
export { diffArchives, mergeArchives, type ArchiveRow, type MergeConflictPolicy, type ArchiveFieldChange, type ArchiveDiffChange, type ArchiveDiffResult, type MergeArchivesOptions, type MergeArchivesResult } from './merge.js';
