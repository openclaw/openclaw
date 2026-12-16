import { isDeepStrictEqual } from "node:util";
import { isDeeplyFrozenPlainData } from "../shared/immutable-data.js";
import { getConfigResolutionFacts, serializeConfigResolutionFacts } from "./resolution-facts.js";
import { projectSetupConfigChanges } from "./source-value-projection.js";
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

export function isAgentResponsePreference(key: string): boolean {
  return (
    key === "verboseDefault" ||
    key === "reasoningDefault" ||
    key === "thinkingDefault" ||
    key === "toolProgressDetail" ||
    key === "typingMode" ||
    key === "humanDelay" ||
    key === "humanDelay.mode" ||
    key === "humanDelay.minMs" ||
    key === "humanDelay.maxMs"
  );
}

export function isDefaultResponsePreference(key: string): boolean {
  return (
    isAgentResponsePreference(key) ||
    key === "typingIntervalSeconds" ||
    key === "blockStreamingDefault" ||
    key === "blockStreamingBreak" ||
    key === "blockStreamingChunk" ||
    key === "blockStreamingChunk.minChars" ||
    key === "blockStreamingChunk.maxChars" ||
    key === "blockStreamingChunk.breakPreference" ||
    key === "blockStreamingCoalesce" ||
    key === "blockStreamingCoalesce.minChars" ||
    key === "blockStreamingCoalesce.maxChars" ||
    key === "blockStreamingCoalesce.idleMs"
  );
}

export function isModelPreferenceOnlyChange(
  before: OpenClawConfig,
  after: OpenClawConfig,
): boolean {
  const previous = before.agents?.defaults?.models;
  const next = after.agents?.defaults?.models;
  if (
    !previous ||
    !next ||
    previous === next ||
    Object.keys(previous).length !== Object.keys(next).length
  ) {
    return false;
  }
  let changed = false;
  for (const [ref, left] of Object.entries(previous)) {
    const right = next[ref];
    if (!Object.hasOwn(next, ref) || !right) {
      return false;
    }
    if (isDeepStrictEqual(left, right)) {
      continue;
    }
    const { alias: previousAlias, streaming: previousStreaming, ...previousOptions } = left;
    const { alias, streaming, ...options } = right;
    if (!isDeepStrictEqual(previousOptions, options)) {
      return false;
    }
    changed ||= previousAlias !== alias || previousStreaming !== streaming;
  }
  const otherInputs = ({ agents, meta, ui, ...rest }: OpenClawConfig) => {
    const { models: _models, ...defaults } = agents?.defaults ?? {};
    const { lastTouchedVersion: _version, ...runtimeMeta } = meta ?? {};
    const { prefs: _prefs, ...otherUi } = ui ?? {};
    return { ...rest, agents: { ...agents, defaults }, meta: runtimeMeta, ui: otherUi };
  };
  return changed && isDeepStrictEqual(otherInputs(before), otherInputs(after));
}

export function isDisplayOnlyConfigChange(
  sourceConfig: OpenClawConfig,
  config: OpenClawConfig,
): boolean {
  const sameEntries = isDeepStrictEqual(sourceConfig.agents?.entries, config.agents?.entries);
  const sameDefaults = isDeepStrictEqual(sourceConfig.agents?.defaults, config.agents?.defaults);
  if (
    (sameEntries && sameDefaults && isDeepStrictEqual(sourceConfig.ui, config.ui)) ||
    !isDeepStrictEqual(
      serializeConfigResolutionFacts(sourceConfig),
      serializeConfigResolutionFacts(config),
    )
  ) {
    return false;
  }
  if (!sameDefaults && isModelPreferenceOnlyChange(sourceConfig, config)) {
    return true;
  }
  const runtimeInputs = ({ ui: _ui, meta, ...rest }: OpenClawConfig) => {
    const { lastTouchedVersion: _lastTouchedVersion, ...runtimeMeta } = meta ?? {};
    if (!sameDefaults && config.agents?.defaults && rest.agents) {
      rest.agents = {
        ...rest.agents,
        defaults: Object.fromEntries(
          Object.entries(rest.agents.defaults ?? {}).filter(
            ([key]) => !isDefaultResponsePreference(key),
          ),
        ),
      };
    }
    const entries = rest.agents?.entries;
    if (!sameEntries && entries) {
      rest.agents = {
        ...rest.agents,
        entries: Object.fromEntries(
          Object.entries(entries).map(([id, { name: _name, identity: _identity, ...entry }]) => [
            id,
            Object.fromEntries(
              Object.entries(entry).filter(([key]) => !isAgentResponsePreference(key)),
            ),
          ]),
        ),
      };
    }
    return { ...rest, meta: runtimeMeta };
  };
  return isDeepStrictEqual(runtimeInputs(sourceConfig), runtimeInputs(config));
}

export function projectDisplayConfigChange(
  runtime: OpenClawConfig,
  before: OpenClawConfig,
  after: OpenClawConfig,
): void {
  if (!isDeepStrictEqual(before.agents, after.agents)) {
    runtime.agents = projectSetupConfigChanges(
      { agents: runtime.agents },
      { agents: before.agents },
      { agents: after.agents },
    ).agents;
  }
  if (after.ui === undefined) {
    delete runtime.ui;
  } else {
    runtime.ui = after.ui;
  }
  if (after.meta === undefined) {
    delete runtime.meta;
  } else {
    runtime.meta = after.meta;
  }
}
