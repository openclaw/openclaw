/** Usage totals for one sampled point in a session usage time series. */
export type SessionUsageTimePoint = {
  /** Unix epoch milliseconds for the sample. */
  timestamp: number;
  /** Input tokens counted in this sample window. */
  input: number;
  /** Output tokens counted in this sample window. */
  output: number;
  /** Cached input tokens read in this sample window. */
  cacheRead: number;
  /** Cached input tokens written in this sample window. */
  cacheWrite: number;
  /** Total billable and cached tokens counted in this sample window. */
  totalTokens: number;
  /** Known USD subtotal for this sample window; a lower bound when costPartial is true. */
  cost: number;
  /** Some measured usage in this sample has no price. Zero then does not mean free. */
  costPartial?: boolean;
  /** Running token total through this sample. */
  cumulativeTokens: number;
  /** Running known USD subtotal through this sample. */
  cumulativeCost: number;
  /** At least one sample through this point has incomplete pricing. */
  cumulativeCostPartial?: boolean;
};

/** Downsampled usage series returned for a single session when requested. */
export type SessionUsageTimeSeries = {
  /** Session id for the series when loaded from a known session record. */
  sessionId?: string;
  /** Ordered samples for charting usage over time. */
  points: SessionUsageTimePoint[];
};
