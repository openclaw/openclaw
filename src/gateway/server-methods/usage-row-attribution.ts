import type { SessionModelUsage } from "../../infra/session-cost-usage.types.js";
import { groupSessionModelUsage } from "../../shared/usage-aggregates.js";
import type { SessionUsageEntry } from "../../shared/usage-types.js";

export function withUsageRowAttribution(source: SessionUsageEntry): SessionUsageEntry {
  const usage = source.usage;
  const modelUsage = usage?.modelUsage && groupSessionModelUsage(usage.modelUsage, "first");
  let row = source;
  if (usage && (usage.confirmedUnknownNames || modelUsage !== usage.modelUsage)) {
    const { confirmedUnknownNames: _internal, ...visible } = usage;
    row = { ...source, usage: { ...visible, modelUsage } };
  }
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
