export type SessionUsageTimePoint = {
  timestamp: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheUnmeasuredInput?: number;
  totalTokens: number;
  /** Known USD subtotal for this sample window; a lower bound when costPartial is true. */
  cost: number;
  /** Some measured usage in this sample has no price. Zero then does not mean free. */
  costPartial?: boolean;
  cumulativeTokens: number;
  /** Running known USD subtotal through this sample. */
  cumulativeCost: number;
  /** At least one sample through this point has incomplete pricing. */
  cumulativeCostPartial?: boolean;
};

export type SessionUsageTimeSeries = {
  sessionId?: string;
  points: SessionUsageTimePoint[];
};
