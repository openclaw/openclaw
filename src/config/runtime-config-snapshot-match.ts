import { isDeepStrictEqual } from "node:util";
import { isDeeplyFrozenPlainData } from "../shared/immutable-data.js";
import { getConfigResolutionFacts, serializeConfigResolutionFacts } from "./resolution-facts.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "./types.js";

export function stableConfigStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableConfigStringify(entry)).join(",")}]`;
  }
  // SAFETY: the guards above establish `value` is a non-null, non-array object, so its own properties are string-keyed.
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).toSorted();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableConfigStringify(record[key])}`)
    .join(",")}}`;
}

export function orderedRuntimeConfig(config: OpenClawConfig) {
  const providers = config.models?.providers;
  return providers && Object.keys(providers).length > 1
    ? { ...config, models: { ...config.models, providers: Object.entries(providers) } }
    : config;
}

export function configSourceSnapshotsMatch(
  left: ConfigFileSnapshot,
  right: ConfigFileSnapshot,
): boolean {
  return (
    left.exists === right.exists &&
    left.valid === right.valid &&
    left.hash === right.hash &&
    isDeepStrictEqual(left.sourceConfig, right.sourceConfig) &&
    isDeepStrictEqual(left.includedPaths, right.includedPaths) &&
    isDeepStrictEqual(left.includeProvenance, right.includeProvenance) &&
    isDeepStrictEqual(
      serializeConfigResolutionFacts(left.sourceConfig),
      serializeConfigResolutionFacts(right.sourceConfig),
    )
  );
}

export function configSnapshotsMatch(left: OpenClawConfig, right: OpenClawConfig): boolean {
  if (left === right) {
    return true;
  }
  if (
    getConfigResolutionFacts(left) !== getConfigResolutionFacts(right) &&
    !isDeepStrictEqual(serializeConfigResolutionFacts(left), serializeConfigResolutionFacts(right))
  ) {
    return false;
  }
  try {
    return stableConfigText(left) === stableConfigText(right);
  } catch {
    return false;
  }
}

const immutableConfigTexts = new WeakMap<OpenClawConfig, string>();

function stableConfigText(config: OpenClawConfig): string {
  if (!isDeeplyFrozenPlainData(config)) {
    return stableConfigStringify(orderedRuntimeConfig(config));
  }
  let text = immutableConfigTexts.get(config);
  if (text === undefined) {
    text = stableConfigStringify(orderedRuntimeConfig(config));
    immutableConfigTexts.set(config, text);
  }
  return text;
}
