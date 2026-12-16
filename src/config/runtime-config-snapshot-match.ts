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

export function isCredentialNeutralAgentPreference(key: string): boolean {
  return (
    key === "verboseDefault" ||
    key === "reasoningDefault" ||
    key === "thinkingDefault" ||
    key === "fastModeDefault" ||
    key === "contextInjection" ||
    key === "bootstrapMaxChars" ||
    key === "bootstrapTotalMaxChars" ||
    key === "toolProgressDetail" ||
    key === "typingMode" ||
    key === "humanDelay" ||
    key === "humanDelay.mode" ||
    key === "humanDelay.minMs" ||
    key === "humanDelay.maxMs"
  );
}

export function isCredentialNeutralAgentDefault(key: string): boolean {
  return (
    isCredentialNeutralAgentPreference(key) ||
    key === "skipBootstrap" ||
    key === "skipOptionalBootstrapFiles" ||
    key === "typingIntervalSeconds" ||
    key === "imageMaxDimensionPx" ||
    key === "imageQuality" ||
    key === "pdfMaxMb" ||
    key === "pdfMaxPages" ||
    key === "startupContext" ||
    key === "startupContext.enabled" ||
    key === "startupContext.applyOn" ||
    key === "startupContext.dailyMemoryDays" ||
    key === "startupContext.maxFileBytes" ||
    key === "startupContext.maxFileChars" ||
    key === "startupContext.maxTotalChars" ||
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
  const runtimeInputs = ({ ui: _ui, meta, ...rest }: OpenClawConfig) => {
    const { lastTouchedVersion: _lastTouchedVersion, ...runtimeMeta } = meta ?? {};
    if (!sameDefaults && config.agents?.defaults && rest.agents) {
      rest.agents = {
        ...rest.agents,
        defaults: Object.fromEntries(
          Object.entries(rest.agents.defaults ?? {}).filter(
            ([key]) => !isCredentialNeutralAgentDefault(key),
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
              Object.entries(entry).filter(([key]) => !isCredentialNeutralAgentPreference(key)),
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
