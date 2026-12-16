import { isDeepStrictEqual } from "node:util";
import { isDeeplyFrozenPlainData } from "../shared/immutable-data.js";
import { getConfigResolutionFacts, serializeConfigResolutionFacts } from "./resolution-facts.js";
import type { OpenClawConfig } from "./types.js";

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
    return stableConfigStringify(config);
  }
  let text = immutableConfigTexts.get(config);
  if (text === undefined) {
    text = stableConfigStringify(config);
    immutableConfigTexts.set(config, text);
  }
  return text;
}

export function isDisplayOnlyConfigChange(
  sourceConfig: OpenClawConfig,
  config: OpenClawConfig,
): boolean {
  if (
    isDeepStrictEqual(sourceConfig.ui, config.ui) ||
    !isDeepStrictEqual(
      serializeConfigResolutionFacts(sourceConfig),
      serializeConfigResolutionFacts(config),
    )
  ) {
    return false;
  }
  const runtimeInputs = ({ ui: _ui, meta, ...rest }: OpenClawConfig) => {
    const { lastTouchedVersion: _lastTouchedVersion, ...runtimeMeta } = meta ?? {};
    return { ...rest, meta: runtimeMeta };
  };
  return isDeepStrictEqual(runtimeInputs(sourceConfig), runtimeInputs(config));
}
