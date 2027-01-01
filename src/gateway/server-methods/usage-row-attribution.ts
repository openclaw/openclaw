import type { SessionModelUsage } from "../../infra/session-cost-usage.types.js";
import { groupSessionModelUsage, usageModelGroup } from "../../shared/usage-aggregates.js";
import type { SessionUsageEntry } from "../../shared/usage-types.js";

export function withUsageRowAttribution(
  source: SessionUsageEntry,
  options?: { preserveRecordedUsage?: boolean },
): SessionUsageEntry {
  const usage = source.usage;
  const measured = usage?.modelUsage;
  const groups = measured && groupSessionModelUsage(measured, "first");
  let row = source;
  if (
    usage &&
    (usage.confirmedUnknownNames || (!options?.preserveRecordedUsage && groups !== measured))
  ) {
    const { confirmedUnknownNames: _internal, ...visible } = usage;
    row = {
      ...source,
      usage: { ...visible, modelUsage: options?.preserveRecordedUsage ? measured : groups },
    };
  }
  if (!groups || (row.modelProvider != null && row.model != null)) {
    return row;
  }
  const matches = (entry: SessionModelUsage) =>
    (row.modelProvider == null || entry.provider === row.modelProvider) &&
    (row.model == null || entry.model === row.model);
  let dominant: SessionModelUsage | undefined;
  let attribution: SessionModelUsage | undefined;
  for (const group of groups) {
    if (dominant && group.totals.totalTokens <= dominant.totals.totalTokens) {
      continue;
    }
    let match = matches(group) ? group : undefined;
    if (!match && measured !== groups) {
      const key = usageModelGroup(group.provider, group.model);
      match = measured?.find(
        (entry) => matches(entry) && usageModelGroup(entry.provider, entry.model) === key,
      );
    }
    if (match) {
      dominant = group;
      attribution = match;
    }
  }
  if (!attribution) {
    return row;
  }
  return {
    ...row,
    modelProvider: row.modelProvider ?? attribution.provider,
    model: row.model ?? attribution.model,
  };
}
