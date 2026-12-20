import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  normalizeGooglePreviewModelId,
  normalizeProviderId,
  parseModelRef,
  splitTrailingAuthProfile,
} from "openclaw/plugin-sdk/model-ref-parse";
import { resolveRemovedGoogleAdaptiveThinkingLevel } from "openclaw/plugin-sdk/provider-thinking-runtime";
import { asObjectRecord } from "openclaw/plugin-sdk/runtime-doctor-migrations";

type LegacyConfigRule = {
  path: Array<string | number>;
  message: string;
  match: (value: unknown) => boolean;
};

type GoogleModelRef = {
  provider: string;
  model: string;
  key: string;
};

const GOOGLE_PROVIDERS = new Set(["google", "google-vertex", "google-gemini-cli"]);

function isAdaptiveValue(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
  return normalized === "adaptive" || normalized === "auto";
}

function readModelPrimary(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  const record = asObjectRecord(value);
  if (typeof record?.primary === "string") {
    const trimmed = record.primary.trim();
    return trimmed || undefined;
  }
  return undefined;
}

function readModelRefs(value: unknown): string[] {
  const refs: string[] = [];
  const primary = readModelPrimary(value);
  if (primary) {
    refs.push(primary);
  }
  const record = asObjectRecord(value);
  if (Array.isArray(record?.fallbacks)) {
    for (const fallback of record.fallbacks) {
      if (typeof fallback === "string" && fallback.trim()) {
        refs.push(fallback.trim());
      }
    }
  }
  return refs;
}

function buildAliasMap(
  ...modelsMaps: Array<Record<string, unknown> | null | undefined>
): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const models of modelsMaps) {
    if (!models) {
      continue;
    }
    for (const [key, entry] of Object.entries(models)) {
      const alias = asObjectRecord(entry)?.alias;
      if (typeof alias === "string" && alias.trim()) {
        aliases.set(alias.trim().toLowerCase(), key);
      }
    }
  }
  return aliases;
}

function parseGoogleModelRef(
  raw: string,
  aliases?: ReadonlyMap<string, string>,
): GoogleModelRef | null {
  const { model: stripped } = splitTrailingAuthProfile(raw.trim());
  const resolvedRaw = aliases?.get(stripped.toLowerCase()) ?? stripped;
  const { model } = splitTrailingAuthProfile(resolvedRaw.trim());
  const parsed = parseModelRef(model, "");
  if (!parsed) {
    return null;
  }
  const provider = normalizeProviderId(parsed.provider);
  if (!GOOGLE_PROVIDERS.has(provider)) {
    return null;
  }
  const normalizedModel = normalizeGooglePreviewModelId(parsed.model);
  return {
    provider,
    model: normalizedModel,
    key: `${provider}/${normalizedModel}`,
  };
}

function findConfiguredThinkingLevelMap(
  cfg: OpenClawConfig,
  provider: string,
  modelId: string,
): Partial<Record<string, string | null>> | undefined {
  const models = cfg.models?.providers?.[provider]?.models;
  if (!Array.isArray(models)) {
    return undefined;
  }
  const found = models.find(
    (entry) =>
      typeof entry?.id === "string" &&
      normalizeGooglePreviewModelId(entry.id).toLowerCase() === modelId.toLowerCase(),
  );
  return found?.thinkingLevelMap;
}

function resolveReplacementForRef(
  cfg: OpenClawConfig,
  rawRef: string,
  aliases?: ReadonlyMap<string, string>,
): { ref: GoogleModelRef; level: "minimal" | "medium" | "high" } | null {
  const ref = parseGoogleModelRef(rawRef, aliases);
  if (!ref) {
    return null;
  }
  const level = resolveRemovedGoogleAdaptiveThinkingLevel({
    provider: ref.provider,
    modelId: ref.model,
    thinkingLevelMap: findConfiguredThinkingLevelMap(cfg, ref.provider, ref.model),
  });
  return level ? { ref, level } : null;
}

function hasAdaptiveRemovedGoogleModelParams(modelsValue: unknown): boolean {
  const models = asObjectRecord(modelsValue);
  if (!models) {
    return false;
  }
  for (const [key, entry] of Object.entries(models)) {
    const params = asObjectRecord(asObjectRecord(entry)?.params);
    if (!isAdaptiveValue(params?.thinking)) {
      continue;
    }
    const ref = parseGoogleModelRef(key);
    if (
      ref &&
      resolveRemovedGoogleAdaptiveThinkingLevel({
        provider: ref.provider,
        modelId: ref.model,
      })
    ) {
      return true;
    }
  }
  return false;
}

function hasAgentAdaptiveOnRemovedGoogle(
  agentValue: unknown,
  defaultModelRaw: string | undefined,
  defaultModels: Record<string, unknown> | null | undefined,
): boolean {
  const agent = asObjectRecord(agentValue);
  if (!agent) {
    return false;
  }
  if (hasAdaptiveRemovedGoogleModelParams(agent.models)) {
    return true;
  }
  if (!isAdaptiveValue(agent.thinkingDefault)) {
    return false;
  }
  const primary = readModelPrimary(agent.model) ?? defaultModelRaw;
  if (!primary) {
    return false;
  }
  const aliases = buildAliasMap(defaultModels, asObjectRecord(agent.models));
  const ref = parseGoogleModelRef(primary, aliases);
  return Boolean(
    ref &&
    resolveRemovedGoogleAdaptiveThinkingLevel({
      provider: ref.provider,
      modelId: ref.model,
    }),
  );
}

function hasLegacyGoogleAdaptiveConfig(agentsValue: unknown): boolean {
  const agents = asObjectRecord(agentsValue);
  if (!agents) {
    return false;
  }
  const defaults = asObjectRecord(agents.defaults);
  const defaultModelRaw = readModelPrimary(defaults?.model);
  const defaultModels = asObjectRecord(defaults?.models);
  if (hasAdaptiveRemovedGoogleModelParams(defaultModels)) {
    return true;
  }
  const defaultsAdaptive = isAdaptiveValue(defaults?.thinkingDefault);
  const hasConfiguredModelThinking = (
    modelsObj: Record<string, unknown> | null | undefined,
    rawRef: string,
    canonKey: string,
  ): boolean => {
    const stripped = splitTrailingAuthProfile(rawRef.trim()).model;
    const existingRaw = asObjectRecord(asObjectRecord(modelsObj?.[stripped])?.params)?.thinking;
    const existingCanon = asObjectRecord(asObjectRecord(modelsObj?.[canonKey])?.params)?.thinking;
    return existingRaw !== undefined || existingCanon !== undefined;
  };
  const needsGlobalMaterialization = (
    rawRefs: readonly string[],
    agentModelsObj?: Record<string, unknown> | null,
  ): boolean => {
    if (!defaultsAdaptive) {
      return false;
    }
    const aliases = buildAliasMap(defaultModels, agentModelsObj);
    for (const rawRef of rawRefs) {
      const ref = parseGoogleModelRef(rawRef, aliases);
      if (
        !ref ||
        !resolveRemovedGoogleAdaptiveThinkingLevel({
          provider: ref.provider,
          modelId: ref.model,
        })
      ) {
        continue;
      }
      if (
        !hasConfiguredModelThinking(defaultModels, rawRef, ref.key) &&
        !hasConfiguredModelThinking(agentModelsObj, rawRef, ref.key)
      ) {
        return true;
      }
    }
    return false;
  };
  if (needsGlobalMaterialization(readModelRefs(defaults?.model))) {
    return true;
  }
  const entries = asObjectRecord(agents.entries);
  if (entries) {
    for (const entry of Object.values(entries)) {
      if (hasAgentAdaptiveOnRemovedGoogle(entry, defaultModelRaw, defaultModels)) {
        return true;
      }
      const record = asObjectRecord(entry);
      if (
        record &&
        record.thinkingDefault === undefined &&
        needsGlobalMaterialization(readModelRefs(record.model), asObjectRecord(record.models))
      ) {
        return true;
      }
    }
  }
  if (Array.isArray(agents.list)) {
    for (const entry of agents.list) {
      if (hasAgentAdaptiveOnRemovedGoogle(entry, defaultModelRaw, defaultModels)) {
        return true;
      }
      const record = asObjectRecord(entry);
      if (
        record &&
        record.thinkingDefault === undefined &&
        needsGlobalMaterialization(readModelRefs(record.model), asObjectRecord(record.models))
      ) {
        return true;
      }
    }
  }
  return false;
}

export const legacyConfigRules: LegacyConfigRule[] = [
  {
    path: ["agents"],
    message:
      'Legacy "adaptive" thinking configured for Google models that only accept fixed thinking levels; run "openclaw doctor --fix" to preserve their prior effective thinking levels.',
    match: hasLegacyGoogleAdaptiveConfig,
  },
];

function migrateModelParamsMap(params: {
  cfg: OpenClawConfig;
  modelsRecord: Record<string, unknown>;
  scopeLabel: string;
  changes: string[];
}): Record<string, unknown> | null {
  let mutated = false;
  const nextModels: Record<string, unknown> = { ...params.modelsRecord };
  for (const [key, entry] of Object.entries(params.modelsRecord)) {
    const entryRecord = asObjectRecord(entry);
    const entryParams = asObjectRecord(entryRecord?.params);
    if (!entryRecord || !entryParams || !isAdaptiveValue(entryParams.thinking)) {
      continue;
    }
    const resolved = resolveReplacementForRef(params.cfg, key);
    if (!resolved) {
      continue;
    }
    nextModels[key] = {
      ...entryRecord,
      params: { ...entryParams, thinking: resolved.level },
    };
    params.changes.push(
      `Migrated ${params.scopeLabel}.${key}.params.thinking from "adaptive" to "${resolved.level}".`,
    );
    mutated = true;
  }
  return mutated ? nextModels : null;
}

export function normalizeCompatibilityConfig({ cfg }: { cfg: OpenClawConfig }): {
  config: OpenClawConfig;
  changes: string[];
} {
  const agents = asObjectRecord(cfg.agents);
  if (!agents) {
    return { config: cfg, changes: [] };
  }
  const changes: string[] = [];
  const defaults = asObjectRecord(agents.defaults);
  const defaultModelRaw = readModelPrimary(defaults?.model);
  const nextDefaults: Record<string, unknown> | null | undefined = defaults
    ? { ...defaults }
    : undefined;
  let defaultsChanged = false;

  const defaultsModels = asObjectRecord(defaults?.models);
  if (defaultsModels) {
    const migratedDefaultsModels = migrateModelParamsMap({
      cfg,
      modelsRecord: defaultsModels,
      scopeLabel: "agents.defaults.models",
      changes,
    });
    if (migratedDefaultsModels && nextDefaults) {
      nextDefaults.models = migratedDefaultsModels;
      defaultsChanged = true;
    }
  }

  const materializeDefaultModelThinking = (
    rawRefs: readonly string[],
    agentModelsObj?: Record<string, unknown> | null,
  ) => {
    if (!isAdaptiveValue(defaults?.thinkingDefault) || !nextDefaults) {
      return;
    }
    const existingModels = asObjectRecord(nextDefaults.models) ?? {};
    const aliases = buildAliasMap(existingModels, agentModelsObj);
    let currentModels: Record<string, unknown> | null = null;
    for (const rawRef of rawRefs) {
      const resolved = resolveReplacementForRef(cfg, rawRef, aliases);
      if (!resolved) {
        continue;
      }
      const stripped = splitTrailingAuthProfile(rawRef.trim()).model;
      const existingAgentRaw = asObjectRecord(
        asObjectRecord(agentModelsObj?.[stripped])?.params,
      )?.thinking;
      const existingAgentCanon = asObjectRecord(
        asObjectRecord(agentModelsObj?.[resolved.ref.key])?.params,
      )?.thinking;
      if (existingAgentRaw !== undefined || existingAgentCanon !== undefined) {
        continue;
      }
      const activeModels = currentModels ?? existingModels;
      const targetKey = Object.hasOwn(activeModels, stripped) ? stripped : resolved.ref.key;
      const existingEntry = asObjectRecord(activeModels[targetKey]);
      const existingParams = asObjectRecord(existingEntry?.params);
      if (existingParams?.thinking !== undefined) {
        continue;
      }
      if (!currentModels) {
        currentModels = { ...existingModels };
      }
      currentModels[targetKey] = {
        ...existingEntry,
        params: {
          ...existingParams,
          thinking: resolved.level,
        },
      };
      nextDefaults.models = currentModels;
      changes.push(
        `Pinned agents.defaults.models.${targetKey}.params.thinking to "${resolved.level}" to preserve prior "adaptive" behavior while keeping agents.defaults.thinkingDefault="adaptive" for other models.`,
      );
      defaultsChanged = true;
    }
  };

  materializeDefaultModelThinking(readModelRefs(defaults?.model));

  const migrateAgentEntry = (
    entryValue: unknown,
    scopePrefix: string,
  ): { nextEntry: unknown; changed: boolean } => {
    const entry = asObjectRecord(entryValue);
    if (!entry) {
      return { nextEntry: entryValue, changed: false };
    }
    const nextEntry: Record<string, unknown> = { ...entry };
    let changed = false;
    const entryModels = asObjectRecord(entry.models);
    if (entryModels) {
      const migratedModels = migrateModelParamsMap({
        cfg,
        modelsRecord: entryModels,
        scopeLabel: `${scopePrefix}.models`,
        changes,
      });
      if (migratedModels) {
        nextEntry.models = migratedModels;
        changed = true;
      }
    }
    const currentDefaultModels = asObjectRecord(nextDefaults?.models);
    const aliases = buildAliasMap(currentDefaultModels, asObjectRecord(nextEntry.models));
    const agentPrimary = readModelPrimary(entry.model) ?? defaultModelRaw;
    if (isAdaptiveValue(entry.thinkingDefault) && agentPrimary) {
      const resolved = resolveReplacementForRef(cfg, agentPrimary, aliases);
      if (resolved) {
        nextEntry.thinkingDefault = resolved.level;
        changes.push(
          `Migrated ${scopePrefix}.thinkingDefault from "adaptive" to "${resolved.level}" for ${resolved.ref.key}.`,
        );
        changed = true;
      }
    } else if (entry.thinkingDefault === undefined) {
      materializeDefaultModelThinking(readModelRefs(entry.model), asObjectRecord(nextEntry.models));
    }
    return { nextEntry, changed };
  };

  let nextEntries: Record<string, unknown> | null | undefined;
  let entriesChanged = false;
  const entriesRecord = asObjectRecord(agents.entries);
  if (entriesRecord) {
    nextEntries = { ...entriesRecord };
    for (const [agentId, entry] of Object.entries(entriesRecord)) {
      const migrated = migrateAgentEntry(entry, `agents.entries.${agentId}`);
      if (migrated.changed) {
        nextEntries[agentId] = migrated.nextEntry;
        entriesChanged = true;
      }
    }
  }

  let nextList: unknown[] | undefined;
  let listChanged = false;
  if (Array.isArray(agents.list)) {
    nextList = agents.list.map((entry, index) => {
      const id = asObjectRecord(entry)?.id;
      const label = typeof id === "string" && id.trim() ? id.trim() : String(index);
      const migrated = migrateAgentEntry(entry, `agents.list[${label}]`);
      if (migrated.changed) {
        listChanged = true;
      }
      return migrated.nextEntry;
    });
  }

  if (!defaultsChanged && !entriesChanged && !listChanged) {
    return { config: cfg, changes: [] };
  }

  return {
    config: {
      ...cfg,
      agents: {
        ...cfg.agents,
        ...(defaultsChanged && nextDefaults ? { defaults: nextDefaults } : {}),
        ...(entriesChanged && nextEntries ? { entries: nextEntries } : {}),
        ...(listChanged && nextList ? { list: nextList } : {}),
      },
    } as OpenClawConfig,
    changes,
  };
}
