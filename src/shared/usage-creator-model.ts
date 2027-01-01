import type { SessionsUsageOverview, UsageCreatorModel } from "./usage-types.js";

export function hasExactCreatorModelSelection(pair: UsageCreatorModel): boolean {
  return (
    (pair.provider !== undefined || pair.model !== undefined) &&
    [pair.provider, pair.model].every(
      (name) =>
        name === undefined || (typeof name === "string" && name !== "unknown" && name !== ""),
    )
  );
}

export function createCreatorModelUsage(pair: UsageCreatorModel) {
  const creators = new Map<string, number>();
  const providers =
    pair.model && pair.provider === undefined ? new Map<string, number>() : undefined;
  return {
    add(key: string, tokens: number, provider: string | undefined) {
      creators.set(key, (creators.get(key) ?? 0) + tokens);
      if (providers && provider && provider !== "unknown" && tokens > 0) {
        providers.set(provider, (providers.get(provider) ?? 0) + tokens);
      }
    },
    finish(): NonNullable<SessionsUsageOverview["creatorModelUsage"]> {
      if (!hasExactCreatorModelSelection(pair)) {
        return { ...pair, unavailable: true };
      }
      return {
        ...pair,
        rows: Array.from(creators, ([key, tokens]) => ({ key, tokens })),
        ...(providers
          ? { providers: Array.from(providers, ([provider, tokens]) => ({ provider, tokens })) }
          : {}),
      };
    },
  };
}
