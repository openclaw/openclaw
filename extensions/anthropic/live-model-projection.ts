import {
  buildOpenAICompatibleLiveModels,
  type LiveModelRowProjection,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import manifest from "./openclaw.plugin.json" with { type: "json" };

type ClaudeListedCapabilities = {
  adaptiveThinking: boolean;
  xhighEffort: boolean;
  maxEffort: boolean;
  disabledThinking?: boolean;
};

function readSupported(capabilities: unknown, path: readonly string[]): boolean | undefined {
  let current = capabilities;
  for (const key of path) {
    current = asOptionalRecord(current)?.[key];
  }
  if (current === null) {
    return false;
  }
  const supported = asOptionalRecord(current)?.supported;
  return typeof supported === "boolean" ? supported : undefined;
}

function readClaudeListedCapabilities(capabilities: unknown): ClaudeListedCapabilities | undefined {
  const adaptiveThinking = readSupported(capabilities, ["thinking", "types", "adaptive"]);
  const xhighEffort = readSupported(capabilities, ["effort", "xhigh"]);
  const maxEffort = readSupported(capabilities, ["effort", "max"]);
  if (adaptiveThinking === undefined || xhighEffort === undefined || maxEffort === undefined) {
    return undefined;
  }
  const disabledThinking = readSupported(capabilities, ["thinking", "types", "disabled"]);
  return {
    adaptiveThinking,
    xhighEffort,
    maxEffort,
    ...(disabledThinking === undefined ? {} : { disabledThinking }),
  };
}

export const projectAnthropicLiveModels: LiveModelRowProjection = (rows, fallback) => {
  const listedCapabilities = new Map<string, ClaudeListedCapabilities>();
  const projectedRows = rows.map((row) => {
    const record = asOptionalRecord(row);
    const id = normalizeOptionalString(record?.id);
    const capabilities = readClaudeListedCapabilities(record?.capabilities);
    if (id && capabilities) {
      listedCapabilities.set(id, capabilities);
      return { ...record, capabilities: { chat: true, ...asOptionalRecord(record?.capabilities) } };
    }
    return row;
  });
  const models = buildOpenAICompatibleLiveModels(projectedRows, fallback, ({ id }) =>
    listedCapabilities.has(id),
  );
  for (const [index, model] of models.entries()) {
    const claudeCapabilities = listedCapabilities.get(model.id);
    if (claudeCapabilities) {
      models[index] = {
        ...model,
        family: manifest.modelCatalog.providers.anthropic.family,
        thinkingLevelMap: {
          ...model.thinkingLevelMap,
          xhigh: claudeCapabilities.xhighEffort ? "xhigh" : null,
          max: claudeCapabilities.maxEffort ? "max" : null,
        },
        params: { ...model.params, claudeCapabilities },
      };
    }
  }
  return models;
};
