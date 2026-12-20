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

function findConfiguredProviderRoute(
  cfg: OpenClawConfig | undefined,
  provider: string,
  modelId: string,
): {
  api?: string;
  baseUrl?: string;
  thinkingLevelMap?: Partial<Record<string, string | null>>;
} {
  const providerConfig = cfg?.models?.providers?.[provider];
  const models = providerConfig?.models;
  const found = Array.isArray(models)
    ? models.find(
        (entry) =>
          typeof entry?.id === "string" &&
          normalizeGooglePreviewModelId(entry.id).toLowerCase() === modelId.toLowerCase(),
      )
    : undefined;
  return {
    api: found?.api ?? providerConfig?.api,
    baseUrl: found?.baseUrl ?? providerConfig?.baseUrl,
    thinkingLevelMap: found?.thinkingLevelMap,
  };
}

function resolveReplacementForRef(
  cfg: OpenClawConfig | undefined,
  rawRef: string,
  aliases?: ReadonlyMap<string, string>,
): { ref: GoogleModelRef; level: "minimal" | "medium" | "high" } | null {
  const ref = parseGoogleModelRef(rawRef, aliases);
  if (!ref) {
    return null;
  }
  const route = findConfiguredProviderRoute(cfg, ref.provider, ref.model);
  const level = resolveRemovedGoogleAdaptiveThinkingLevel({
    provider: ref.provider,
    modelId: ref.model,
    api: route.api,
    baseUrl: route.baseUrl,
    thinkingLevelMap: route.thinkingLevelMap,
  });
  return level ? { ref, level } : null;
}

function resolveUniformAllowedGoogleLevel(params: {
  cfg?: OpenClawConfig;
  agent: Record<string, unknown>;
  aliases: ReadonlyMap<string, string>;
}): "minimal" | "medium" | "high" | null {
  const allow = asObjectRecord(params.agent.modelPolicy)?.allow;
  if (!Array.isArray(allow) || allow.length === 0) {
    return null;
  }
  let sharedLevel: "minimal" | "medium" | "high" | null = null;
  for (const item of allow) {
    if (typeof item !== "string" || !item.trim()) {
      return null;
    }
    const resolved = resolveReplacementForRef(params.cfg, item, params.aliases);
    if (!resolved) {
      return null;
    }
    if (sharedLevel === null) {
      sharedLevel = resolved.level;
    } else if (sharedLevel !== resolved.level) {
      return null;
    }
  }
  return sharedLevel;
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

function hasConfiguredModelThinking(
  modelsObj: Record<string, unknown> | null | undefined,
  rawRef: string,
  canonKey: string,
): boolean {
  const stripped = splitTrailingAuthProfile(rawRef.trim()).model;
  const existingRaw = asObjectRecord(asObjectRecord(modelsObj?.[stripped])?.params)?.thinking;
  const existingCanon = asObjectRecord(asObjectRecord(modelsObj?.[canonKey])?.params)?.thinking;
  return existingRaw !== undefined || existingCanon !== undefined;
}

function hasAgentAutoMigratableAdaptive(params: {
  agentValue: unknown;
  defaultModelRefs: readonly string[];
  defaultsAdaptive: boolean;
  defaultModels: Record<string, unknown> | null | undefined;
}): boolean {
  const agent = asObjectRecord(params.agentValue);
  if (!agent) {
    return false;
  }
  const agentModels = asObjectRecord(agent.models);
  if (hasAdaptiveRemovedGoogleModelParams(agentModels)) {
    return true;
  }
  const aliases = buildAliasMap(params.defaultModels, agentModels);
  const agentRefs = readModelRefs(agent.model);
  const effectiveRefs = agentRefs.length > 0 ? agentRefs : params.defaultModelRefs;
  if (isAdaptiveValue(agent.thinkingDefault)) {
    if (params.defaultsAdaptive) {
      return effectiveRefs.some((rawRef) => {
        const ref = parseGoogleModelRef(rawRef, aliases);
        return Boolean(
          ref &&
          resolveRemovedGoogleAdaptiveThinkingLevel({
            provider: ref.provider,
            modelId: ref.model,
          }),
        );
      });
    }
    return resolveUniformAllowedGoogleLevel({ agent, aliases }) !== null;
  }
  if (agent.thinkingDefault === undefined && params.defaultsAdaptive) {
    for (const rawRef of agentRefs) {
      const ref = parseGoogleModelRef(rawRef, aliases);
      if (
        ref &&
        resolveRemovedGoogleAdaptiveThinkingLevel({
          provider: ref.provider,
          modelId: ref.model,
        }) &&
        !hasConfiguredModelThinking(params.defaultModels, rawRef, ref.key) &&
        !hasConfiguredModelThinking(agentModels, rawRef, ref.key)
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasLegacyGoogleAdaptiveConfig(agentsValue: unknown): boolean {
  const agents = asObjectRecord(agentsValue);
  if (!agents) {
    return false;
  }
  const defaults = asObjectRecord(agents.defaults);
  const defaultModelRefs = readModelRefs(defaults?.model);
  const defaultModels = asObjectRecord(defaults?.models);
  if (hasAdaptiveRemovedGoogleModelParams(defaultModels)) {
    return true;
  }
  const defaultsAdaptive = isAdaptiveValue(defaults?.thinkingDefault);
  if (defaultsAdaptive) {
    const aliases = buildAliasMap(defaultModels);
    for (const rawRef of defaultModelRefs) {
      const ref = parseGoogleModelRef(rawRef, aliases);
      if (
        ref &&
        resolveRemovedGoogleAdaptiveThinkingLevel({
          provider: ref.provider,
          modelId: ref.model,
        }) &&
        !hasConfiguredModelThinking(defaultModels, rawRef, ref.key)
      ) {
        return true;
      }
    }
  }
  const entries = asObjectRecord(agents.entries);
  if (entries) {
    for (const entry of Object.values(entries)) {
      if (
        hasAgentAutoMigratableAdaptive({
          agentValue: entry,
          defaultModelRefs,
          defaultsAdaptive,
          defaultModels,
        })
      ) {
        return true;
      }
    }
  }
  if (Array.isArray(agents.list)) {
    for (const entry of agents.list) {
      if (
        hasAgentAutoMigratableAdaptive({
          agentValue: entry,
          defaultModelRefs,
          defaultsAdaptive,
          defaultModels,
        })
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

function pinRemovedGoogleRefsInModelsMap(params: {
  cfg: OpenClawConfig;
  rawRefs: readonly string[];
  targetModels: Record<string, unknown> | null | undefined;
  skipModels?: Record<string, unknown> | null | undefined;
  aliases: ReadonlyMap<string, string>;
  scopeLabel: string;
  reason: string;
  changes: string[];
}): Record<string, unknown> | null {
  const existingModels = params.targetModels ?? {};
  let nextModels: Record<string, unknown> | null = null;
  for (const rawRef of params.rawRefs) {
    const resolved = resolveReplacementForRef(params.cfg, rawRef, params.aliases);
    if (!resolved) {
      continue;
    }
    if (
      params.skipModels &&
      hasConfiguredModelThinking(params.skipModels, rawRef, resolved.ref.key)
    ) {
      continue;
    }
    const activeModels = nextModels ?? existingModels;
    const stripped = splitTrailingAuthProfile(rawRef.trim()).model;
    const targetKey = Object.hasOwn(activeModels, stripped) ? stripped : resolved.ref.key;
    const existingEntry = asObjectRecord(activeModels[targetKey]);
    const existingParams = asObjectRecord(existingEntry?.params);
    if (existingParams?.thinking !== undefined) {
      continue;
    }
    if (!nextModels) {
      nextModels = { ...existingModels };
    }
    nextModels[targetKey] = {
      ...existingEntry,
      params: {
        ...existingParams,
        thinking: resolved.level,
      },
    };
    params.changes.push(
      `Pinned ${params.scopeLabel}.${targetKey}.params.thinking to "${resolved.level}" ${params.reason}.`,
    );
  }
  return nextModels;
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
  const defaultModelRefs = readModelRefs(defaults?.model);
  const defaultsAdaptive = isAdaptiveValue(defaults?.thinkingDefault);
  const nextDefaults: Record<string, unknown> | undefined = defaults ? { ...defaults } : undefined;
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

  const materializeInDefaults = (
    rawRefs: readonly string[],
    agentModelsObj?: Record<string, unknown> | null,
  ) => {
    if (!defaultsAdaptive || !nextDefaults) {
      return;
    }
    const existingDefaultModels = asObjectRecord(nextDefaults.models);
    const aliases = buildAliasMap(existingDefaultModels, agentModelsObj);
    const pinned = pinRemovedGoogleRefsInModelsMap({
      cfg,
      rawRefs,
      targetModels: existingDefaultModels,
      skipModels: agentModelsObj,
      aliases,
      scopeLabel: "agents.defaults.models",
      reason:
        'to preserve prior "adaptive" behavior while keeping agents.defaults.thinkingDefault="adaptive" for other models',
      changes,
    });
    if (pinned) {
      nextDefaults.models = pinned;
      defaultsChanged = true;
    }
  };

  materializeInDefaults(defaultModelRefs);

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
    const currentEntryModels = asObjectRecord(nextEntry.models);
    const aliases = buildAliasMap(currentDefaultModels, currentEntryModels);
    const agentRefs = readModelRefs(entry.model);
    const effectiveRefs = agentRefs.length > 0 ? agentRefs : defaultModelRefs;

    if (isAdaptiveValue(entry.thinkingDefault)) {
      if (defaultsAdaptive) {
        const hasRemovedRef = effectiveRefs.some((rawRef) =>
          Boolean(resolveReplacementForRef(cfg, rawRef, aliases)),
        );
        if (hasRemovedRef) {
          const nextEntryModels: Record<string, unknown> = { ...currentEntryModels };
          const allKnownKeys = new Set<string>([
            ...Object.keys(currentDefaultModels ?? {}),
            ...Object.keys(currentEntryModels ?? {}),
          ]);
          for (const key of allKnownKeys) {
            const existingAgentEntry = asObjectRecord(nextEntryModels[key]);
            const existingAgentParams = asObjectRecord(existingAgentEntry?.params);
            const existingDefaultEntry = asObjectRecord(currentDefaultModels?.[key]);
            const existingDefaultParams = asObjectRecord(existingDefaultEntry?.params);
            const priorModelThinking =
              existingAgentParams?.thinking !== undefined
                ? existingAgentParams.thinking
                : existingDefaultParams?.thinking;
            if (priorModelThinking === undefined) {
              continue;
            }
            const resolved = resolveReplacementForRef(cfg, key, aliases);
            const targetThinking = resolved ? resolved.level : "adaptive";
            if (
              existingAgentParams?.thinking === targetThinking ||
              (targetThinking === "adaptive" && isAdaptiveValue(priorModelThinking))
            ) {
              continue;
            }
            nextEntryModels[key] = {
              ...existingAgentEntry,
              params: {
                ...existingAgentParams,
                thinking: targetThinking,
              },
            };
            changes.push(
              `Pinned ${scopePrefix}.models.${key}.params.thinking to "${targetThinking}" to preserve prior effective agent thinkingDefault="adaptive" precedence.`,
            );
          }
          delete nextEntry.thinkingDefault;
          changes.push(
            `Replaced ${scopePrefix}.thinkingDefault="adaptive" with per-model pins so unaffected models preserve prior effective "adaptive" behavior.`,
          );
          const pinned = pinRemovedGoogleRefsInModelsMap({
            cfg,
            rawRefs: effectiveRefs,
            targetModels: nextEntryModels,
            aliases,
            scopeLabel: `${scopePrefix}.models`,
            reason:
              'to preserve prior "adaptive" behavior without affecting other models in this agent',
            changes,
          });
          nextEntry.models = pinned ?? nextEntryModels;
          changed = true;
        }
      } else {
        const uniformLevel = resolveUniformAllowedGoogleLevel({ cfg, agent: entry, aliases });
        if (uniformLevel) {
          nextEntry.thinkingDefault = uniformLevel;
          changes.push(
            `Migrated ${scopePrefix}.thinkingDefault from "adaptive" to "${uniformLevel}" for allowlist-scoped Google models.`,
          );
          changed = true;
        }
      }
    } else if (entry.thinkingDefault === undefined) {
      materializeInDefaults(agentRefs, currentEntryModels);
    }
    return { nextEntry, changed };
  };

  let nextEntries: Record<string, unknown> | undefined;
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
