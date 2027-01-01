import type { UsageCreatorModel } from "./usage-types.js";

export function hasExactCreatorModelSelection(pair: UsageCreatorModel): boolean {
  return (
    (pair.provider !== undefined || pair.model !== undefined) &&
    [pair.provider, pair.model].every(
      (name) =>
        name === undefined || (typeof name === "string" && name !== "unknown" && name !== ""),
    )
  );
}
