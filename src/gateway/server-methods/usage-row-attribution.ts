import { groupSessionModelUsage } from "../../infra/session-cost-usage-rollup.js";
import type { SessionModelUsage } from "../../infra/session-cost-usage.types.js";
import type { SessionUsageEntry } from "../../shared/usage-types.js";

export function withUsageRowAttribution(source: SessionUsageEntry): SessionUsageEntry {
  const usage = source.usage;
  const modelUsage = usage?.modelUsage && groupSessionModelUsage(usage.modelUsage);
  const row =
    usage && modelUsage !== usage.modelUsage
      ? { ...source, usage: { ...usage, modelUsage } }
      : source;
  if (row.modelProvider != null && row.model != null) {
    return row;
  }
  let dominant: SessionModelUsage | undefined;
  for (const entry of row.usage?.modelUsage ?? []) {
    if (
      (row.modelProvider != null && entry.provider !== row.modelProvider) ||
      (row.model != null && entry.model !== row.model)
    ) {
      continue;
    }
    if (!dominant || entry.totals.totalTokens > dominant.totals.totalTokens) {
      dominant = entry;
    }
  }
  if (!dominant) {
    return row;
  }
  return {
    ...row,
    modelProvider: row.modelProvider ?? dominant.provider,
    model: row.model ?? dominant.model,
  };
}
