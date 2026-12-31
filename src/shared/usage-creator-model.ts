import type {
  SessionDailyModelUsage,
  SessionModelUsage,
} from "../infra/session-cost-usage.types.js";
import type { UsageCreatorModel } from "./usage-types.js";

export type UsageCreatorModelVerification = UsageCreatorModel & { selectedDays?: string[] };

export const ambiguousUsageId = (id: string | null | undefined) => id === null || id === "unknown";

export function countCreatorModelTokens(
  entries: readonly (SessionDailyModelUsage | SessionModelUsage)[],
  pair: UsageCreatorModel,
  days?: ReadonlySet<string>,
  singleCallGroups?: ReadonlySet<SessionModelUsage | SessionDailyModelUsage>,
) {
  let tokens: number | undefined;
  let possibleTokens = 0;
  let calls = 0;
  let needsCheck = false;
  const matches = (selected: string | null | undefined, value: string | null, legacy: boolean) =>
    selected === undefined ||
    selected === value ||
    (legacy && ambiguousUsageId(selected) && ambiguousUsageId(value));
  for (const entry of entries) {
    if ("date" in entry && days?.size && !days.has(entry.date)) {
      continue;
    }
    const provider = entry.provider || null;
    const model = entry.model || null;
    if (!matches(pair.provider, provider, true) || !matches(pair.model, model, true)) {
      continue;
    }
    const amount = "tokens" in entry ? entry.tokens : entry.totals.totalTokens;
    possibleTokens += amount;
    calls += entry.count;
    needsCheck ||=
      entry.count > 1 &&
      !singleCallGroups?.has(entry) &&
      (ambiguousUsageId(pair.provider) || ambiguousUsageId(pair.model));
    if (matches(pair.provider, provider, false) && matches(pair.model, model, false)) {
      tokens = (tokens ?? 0) + amount;
    }
  }
  return { tokens, possibleTokens, calls, needsCheck };
}
