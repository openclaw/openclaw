import fs from "node:fs";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeGooglePreviewModelId } from "@openclaw/model-catalog-core/provider-model-id-normalize";
import { asNullableRecord as asObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { tryResolveAmbientOwnerAgentId } from "../../../agents/agent-scope-config.js";
import { splitTrailingAuthProfile } from "../../../agents/model-ref-profile.js";
import { parseModelRef } from "../../../agents/model-selection-normalize.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { prepareProviderModelPolicySurfaces } from "../../../plugins/provider-model-routes.js";
import {
  createGoogleAdaptiveRouteResolver,
  preloadGoogleAdaptiveAuthStores,
  resolveRemovedGoogleAdaptiveThinkingLevel,
  type GoogleAdaptiveRouteResolver,
} from "./google-adaptive-route.js";
import { resolveDoctorModelSessionTargets } from "./model-session-targets.js";
import { isPostCoreConvergencePass, isUpdatePackageSwapInProgress } from "./update-phase.js";

type GoogleModelRef = {
  provider: string;
  model: string;
  key: string;
  profile?: string;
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

function readModelFallbacks(value: unknown): string[] {
  const record = asObjectRecord(value);
  if (!Array.isArray(record?.fallbacks)) {
    return [];
  }
  return record.fallbacks
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim());
}

function readModelRefs(value: unknown): string[] {
  const refs: string[] = [];
  const primary = readModelPrimary(value);
  if (primary) {
    refs.push(primary);
  }
  refs.push(...readModelFallbacks(value));
  return refs;
}

function readEffectiveAgentModelRefs(
  agent: Record<string, unknown>,
  defaults: Record<string, unknown> | null | undefined,
): { primary?: string; refs: string[] } {
  const primary = readModelPrimary(agent.model) ?? readModelPrimary(defaults?.model);
  const agentModelRecord = asObjectRecord(agent.model);
  const fallbacks = Array.isArray(agentModelRecord?.fallbacks)
    ? readModelFallbacks(agentModelRecord)
    : readModelFallbacks(defaults?.model);
  const refs = primary ? [primary, ...fallbacks] : [...fallbacks];
  return { primary, refs };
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
  const initial = splitTrailingAuthProfile(raw.trim());
  if (initial.model.includes("*")) {
    return null;
  }
  const resolvedRaw = aliases?.get(initial.model.toLowerCase()) ?? initial.model;
  const resolved = splitTrailingAuthProfile(resolvedRaw.trim());
  if (resolved.model.includes("*")) {
    return null;
  }
  const parsed = parseModelRef(resolved.model, "");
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
    profile: initial.profile ?? resolved.profile,
  };
}

function buildConfiguredProfilePinMap(
  rawRefs: readonly string[],
  aliases?: ReadonlyMap<string, string>,
): Map<string, string> {
  const pins = new Map<string, string | null>();
  for (const rawRef of rawRefs) {
    const ref = parseGoogleModelRef(rawRef, aliases);
    if (!ref) {
      continue;
    }
    const existing = pins.get(ref.key);
    const nextPin = ref.profile ?? null;
    if (existing === undefined) {
      pins.set(ref.key, nextPin);
    } else if (existing !== nextPin) {
      pins.set(ref.key, null);
    }
  }
  const resolved = new Map<string, string>();
  for (const [key, pin] of pins) {
    if (pin) {
      resolved.set(key, pin);
    }
  }
  return resolved;
}

function resolveReplacementForRef(params: {
  rawRef: string;
  aliases?: ReadonlyMap<string, string>;
  configuredPins?: ReadonlyMap<string, string>;
  agentId?: string;
  resolveRoute: GoogleAdaptiveRouteResolver;
}): { ref: GoogleModelRef; level: "minimal" | "medium" | "high" } | null {
  const ref = parseGoogleModelRef(params.rawRef, params.aliases);
  if (!ref) {
    return null;
  }
  const pinnedProfileId = ref.profile ?? params.configuredPins?.get(ref.key);
  const route = params.resolveRoute({
    provider: ref.provider,
    modelId: ref.model,
    agentId: params.agentId,
    pinnedProfileId,
  });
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
  agent: Record<string, unknown>;
  defaults: Record<string, unknown> | null | undefined;
  aliases: ReadonlyMap<string, string>;
  agentId?: string;
  resolveRoute: GoogleAdaptiveRouteResolver;
}): "minimal" | "medium" | "high" | null {
  const allow = asObjectRecord(params.agent.modelPolicy)?.allow;
  if (!Array.isArray(allow) || allow.length === 0) {
    return null;
  }
  const effective = readEffectiveAgentModelRefs(params.agent, params.defaults);
  if (!effective.primary) {
    return null;
  }
  const scopedRefs: unknown[] = [
    ...allow,
    ...effective.refs,
    ...readModelRefs(asObjectRecord(params.agent.heartbeat)?.model),
    ...readModelRefs(asObjectRecord(params.agent.subagents)?.model),
  ];
  let sharedLevel: "minimal" | "medium" | "high" | null = null;
  for (const item of scopedRefs) {
    if (typeof item !== "string" || !item.trim() || item.includes("*")) {
      return null;
    }
    const resolved = resolveReplacementForRef({
      rawRef: item,
      aliases: params.aliases,
      agentId: params.agentId,
      resolveRoute: params.resolveRoute,
    });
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

function readConfiguredModelThinking(
  modelsObj: Record<string, unknown> | null | undefined,
  rawRef: string,
  canonKey: string,
): unknown {
  const stripped = splitTrailingAuthProfile(rawRef.trim()).model;
  const existingRaw = asObjectRecord(asObjectRecord(modelsObj?.[stripped])?.params)?.thinking;
  if (existingRaw !== undefined) {
    return existingRaw;
  }
  return asObjectRecord(asObjectRecord(modelsObj?.[canonKey])?.params)?.thinking;
}

function hasConfiguredModelThinking(
  modelsObj: Record<string, unknown> | null | undefined,
  rawRef: string,
  canonKey: string,
): boolean {
  return readConfiguredModelThinking(modelsObj, rawRef, canonKey) !== undefined;
}

function hasAnyAdaptiveModelParam(modelsValue: unknown): boolean {
  const models = asObjectRecord(modelsValue);
  if (!models) {
    return false;
  }
  for (const entry of Object.values(models)) {
    const params = asObjectRecord(asObjectRecord(entry)?.params);
    if (isAdaptiveValue(params?.thinking)) {
      return true;
    }
  }
  return false;
}

function hasAnyAdaptiveConfigCandidate(agents: Record<string, unknown>): boolean {
  const defaults = asObjectRecord(agents.defaults);
  if (isAdaptiveValue(defaults?.thinkingDefault) || hasAnyAdaptiveModelParam(defaults?.models)) {
    return true;
  }
  const entries = asObjectRecord(agents.entries);
  if (entries) {
    for (const entry of Object.values(entries)) {
      const record = asObjectRecord(entry);
      if (isAdaptiveValue(record?.thinkingDefault) || hasAnyAdaptiveModelParam(record?.models)) {
        return true;
      }
    }
  }
  if (Array.isArray(agents.list)) {
    for (const entry of agents.list) {
      const record = asObjectRecord(entry);
      if (isAdaptiveValue(record?.thinkingDefault) || hasAnyAdaptiveModelParam(record?.models)) {
        return true;
      }
    }
  }
  return false;
}

function migrateModelParamsMap(params: {
  modelsRecord: Record<string, unknown>;
  scopeLabel: string;
  agentId?: string;
  configuredPins?: ReadonlyMap<string, string>;
  resolveRoute: GoogleAdaptiveRouteResolver;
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
    const resolved = resolveReplacementForRef({
      rawRef: key,
      configuredPins: params.configuredPins,
      agentId: params.agentId,
      resolveRoute: params.resolveRoute,
    });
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
  rawRefs: readonly string[];
  targetModels: Record<string, unknown> | null | undefined;
  skipModels?: Record<string, unknown> | null | undefined;
  aliases: ReadonlyMap<string, string>;
  configuredPins?: ReadonlyMap<string, string>;
  scopeLabel: string;
  reason: string;
  agentId?: string;
  resolveRoute: GoogleAdaptiveRouteResolver;
  changes: string[];
}): Record<string, unknown> | null {
  const existingModels = params.targetModels ?? {};
  let nextModels: Record<string, unknown> | null = null;
  for (const rawRef of params.rawRefs) {
    const resolved = resolveReplacementForRef({
      rawRef,
      aliases: params.aliases,
      configuredPins: params.configuredPins,
      agentId: params.agentId,
      resolveRoute: params.resolveRoute,
    });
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

function migrateGoogleAdaptiveConfig(params: {
  cfg: OpenClawConfig;
  resolveRoute: GoogleAdaptiveRouteResolver;
}): {
  config: OpenClawConfig;
  changes: string[];
} {
  const { cfg, resolveRoute } = params;
  const agents = asObjectRecord(cfg.agents);
  if (!agents) {
    return { config: cfg, changes: [] };
  }
  const defaultAgentId = tryResolveAmbientOwnerAgentId(cfg);
  const changes: string[] = [];
  const defaults = asObjectRecord(agents.defaults);
  const defaultModelRefs = readModelRefs(defaults?.model);
  const defaultsAdaptive = isAdaptiveValue(defaults?.thinkingDefault);
  const nextDefaults: Record<string, unknown> | undefined = defaults ? { ...defaults } : undefined;
  let defaultsChanged = false;

  const defaultsModels = asObjectRecord(defaults?.models);
  const inheritedDefaultModelKeys = defaultsModels
    ? Object.entries(defaultsModels)
        .filter(([, entryVal]) => {
          const thinking = asObjectRecord(asObjectRecord(entryVal)?.params)?.thinking;
          return isAdaptiveValue(thinking) || (defaultsAdaptive && thinking === undefined);
        })
        .map(([key]) => key)
    : [];
  const defaultRawAllow = asObjectRecord(defaults?.modelPolicy)?.allow;
  const defaultAllowedRefs = Array.isArray(defaultRawAllow)
    ? defaultRawAllow.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      )
    : [];
  const defaultConfiguredPins = buildConfiguredProfilePinMap(
    defaultModelRefs,
    buildAliasMap(defaultsModels),
  );
  if (defaultsModels) {
    const migratedDefaultsModels = migrateModelParamsMap({
      modelsRecord: defaultsModels,
      scopeLabel: "agents.defaults.models",
      agentId: defaultAgentId,
      configuredPins: defaultConfiguredPins,
      resolveRoute,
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
    agentId: string | undefined = defaultAgentId,
  ) => {
    if (!defaultsAdaptive || !nextDefaults) {
      return;
    }
    const existingDefaultModels = asObjectRecord(nextDefaults.models);
    const aliases = buildAliasMap(existingDefaultModels, agentModelsObj);
    const pinned = pinRemovedGoogleRefsInModelsMap({
      rawRefs,
      targetModels: existingDefaultModels,
      skipModels: agentModelsObj,
      aliases,
      scopeLabel: "agents.defaults.models",
      reason:
        'to preserve prior "adaptive" behavior while keeping agents.defaults.thinkingDefault="adaptive" for other models',
      agentId,
      resolveRoute,
      changes,
    });
    if (pinned) {
      nextDefaults.models = pinned;
      defaultsChanged = true;
    }
  };

  materializeInDefaults([
    ...defaultModelRefs,
    ...Object.keys(defaultsModels ?? {}),
    ...defaultAllowedRefs,
  ]);

  const migrateAgentEntry = (
    entryValue: unknown,
    scopePrefix: string,
    agentId?: string,
  ): { nextEntry: unknown; changed: boolean } => {
    const entry = asObjectRecord(entryValue);
    if (!entry) {
      return { nextEntry: entryValue, changed: false };
    }
    const effectiveAgentId = agentId ?? defaultAgentId;
    const nextEntry: Record<string, unknown> = { ...entry };
    let changed = false;
    const entryModels = asObjectRecord(entry.models);
    const effectiveRefs = readEffectiveAgentModelRefs(entry, defaults).refs;
    const entryConfiguredPins = buildConfiguredProfilePinMap(
      effectiveRefs,
      buildAliasMap(asObjectRecord(nextDefaults?.models), entryModels),
    );
    if (entryModels) {
      const migratedModels = migrateModelParamsMap({
        modelsRecord: entryModels,
        scopeLabel: `${scopePrefix}.models`,
        agentId: effectiveAgentId,
        configuredPins: entryConfiguredPins,
        resolveRoute,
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

    if (isAdaptiveValue(entry.thinkingDefault)) {
      if (defaultsAdaptive) {
        const allKnownKeys = new Set<string>([
          ...Object.keys(currentDefaultModels ?? {}),
          ...Object.keys(currentEntryModels ?? {}),
        ]);
        const rawAllow = asObjectRecord(entry.modelPolicy)?.allow;
        const allowedRefs = Array.isArray(rawAllow)
          ? rawAllow.filter(
              (item): item is string => typeof item === "string" && item.trim().length > 0,
            )
          : [];
        const collapseCandidates = [...effectiveRefs, ...allKnownKeys, ...allowedRefs];
        const hasRemovedRef = collapseCandidates.some((rawRef) =>
          Boolean(
            resolveReplacementForRef({
              rawRef,
              aliases,
              configuredPins: entryConfiguredPins,
              agentId: effectiveAgentId,
              resolveRoute,
            }),
          ),
        );
        if (hasRemovedRef) {
          const nextEntryModels: Record<string, unknown> = { ...currentEntryModels };
          for (const key of allKnownKeys) {
            const existingAgentEntry = asObjectRecord(nextEntryModels[key]);
            const existingAgentParams = asObjectRecord(existingAgentEntry?.params);
            const existingDefaultEntry = asObjectRecord(currentDefaultModels?.[key]);
            const existingDefaultParams = asObjectRecord(existingDefaultEntry?.params);
            const resolved = resolveReplacementForRef({
              rawRef: key,
              aliases,
              configuredPins: entryConfiguredPins,
              agentId: effectiveAgentId,
              resolveRoute,
            });
            if (resolved) {
              if (
                existingAgentParams?.thinking === resolved.level ||
                (existingAgentParams?.thinking === undefined &&
                  existingDefaultParams?.thinking === resolved.level)
              ) {
                continue;
              }
              nextEntryModels[key] = {
                ...existingAgentEntry,
                params: {
                  ...existingAgentParams,
                  thinking: resolved.level,
                },
              };
              changes.push(
                `Pinned ${scopePrefix}.models.${key}.params.thinking to "${resolved.level}" to preserve prior effective agent thinkingDefault="adaptive" precedence.`,
              );
              continue;
            }
            const priorModelThinking =
              existingAgentParams?.thinking !== undefined
                ? existingAgentParams.thinking
                : existingDefaultParams?.thinking;
            if (priorModelThinking === undefined) {
              continue;
            }
            if (
              existingAgentParams?.thinking === "adaptive" ||
              isAdaptiveValue(priorModelThinking)
            ) {
              continue;
            }
            nextEntryModels[key] = {
              ...existingAgentEntry,
              params: {
                ...existingAgentParams,
                thinking: "adaptive",
              },
            };
            changes.push(
              `Pinned ${scopePrefix}.models.${key}.params.thinking to "adaptive" to preserve prior effective agent thinkingDefault="adaptive" precedence.`,
            );
          }
          delete nextEntry.thinkingDefault;
          changes.push(
            `Replaced ${scopePrefix}.thinkingDefault="adaptive" with per-model pins so unaffected models preserve prior effective "adaptive" behavior.`,
          );
          const pinned = pinRemovedGoogleRefsInModelsMap({
            rawRefs: [...effectiveRefs, ...allowedRefs],
            targetModels: nextEntryModels,
            aliases,
            configuredPins: entryConfiguredPins,
            scopeLabel: `${scopePrefix}.models`,
            reason:
              'to preserve prior "adaptive" behavior without affecting other models in this agent',
            agentId: effectiveAgentId,
            resolveRoute,
            changes,
          });
          const finalEntryModels = pinned ?? nextEntryModels;
          if (Object.keys(finalEntryModels).length > 0 || entry.models !== undefined) {
            nextEntry.models = finalEntryModels;
          }
          changed = true;
        }
      } else {
        const uniformLevel = resolveUniformAllowedGoogleLevel({
          agent: entry,
          defaults,
          aliases,
          agentId: effectiveAgentId,
          resolveRoute,
        });
        if (uniformLevel) {
          nextEntry.thinkingDefault = uniformLevel;
          changes.push(
            `Migrated ${scopePrefix}.thinkingDefault from "adaptive" to "${uniformLevel}" for allowlist-scoped Google models.`,
          );
          changed = true;
        }
      }
    } else if (entry.thinkingDefault === undefined) {
      const agentSpecificRefs: string[] = [];
      const sharedRefs: string[] = [];
      const rawEntryAllow = asObjectRecord(entry.modelPolicy)?.allow;
      const entryAllowedRefs = Array.isArray(rawEntryAllow)
        ? rawEntryAllow.filter(
            (item): item is string => typeof item === "string" && item.trim().length > 0,
          )
        : [];
      const entryModelKeys = defaultsAdaptive ? Object.keys(entryModels ?? {}) : [];
      const candidateRefs = [
        ...effectiveRefs,
        ...inheritedDefaultModelKeys,
        ...entryModelKeys,
        ...entryAllowedRefs,
      ];
      for (const rawRef of candidateRefs) {
        const agentResolved = resolveReplacementForRef({
          rawRef,
          aliases,
          configuredPins: entryConfiguredPins,
          agentId: effectiveAgentId,
          resolveRoute,
        });
        if (!agentResolved) {
          continue;
        }
        if (hasConfiguredModelThinking(entryModels, rawRef, agentResolved.ref.key)) {
          continue;
        }
        const originalDefaultThinking = readConfiguredModelThinking(
          defaultsModels,
          rawRef,
          agentResolved.ref.key,
        );
        if (originalDefaultThinking !== undefined) {
          if (!isAdaptiveValue(originalDefaultThinking)) {
            continue;
          }
          const migratedDefaultThinking = readConfiguredModelThinking(
            currentDefaultModels,
            rawRef,
            agentResolved.ref.key,
          );
          if (migratedDefaultThinking !== agentResolved.level) {
            agentSpecificRefs.push(rawRef);
          }
          continue;
        }
        if (!defaultsAdaptive) {
          continue;
        }
        const currentDefaultThinking = readConfiguredModelThinking(
          currentDefaultModels,
          rawRef,
          agentResolved.ref.key,
        );
        if (currentDefaultThinking !== undefined) {
          if (currentDefaultThinking !== agentResolved.level) {
            agentSpecificRefs.push(rawRef);
          }
          continue;
        }
        if (
          entryModels &&
          (Object.hasOwn(entryModels, rawRef) || Object.hasOwn(entryModels, agentResolved.ref.key))
        ) {
          agentSpecificRefs.push(rawRef);
          continue;
        }
        const defaultResolved = resolveReplacementForRef({
          rawRef,
          aliases,
          agentId: defaultAgentId,
          resolveRoute,
        });
        if (defaultResolved && defaultResolved.level === agentResolved.level) {
          sharedRefs.push(rawRef);
        } else {
          agentSpecificRefs.push(rawRef);
        }
      }
      if (sharedRefs.length > 0) {
        materializeInDefaults(sharedRefs, currentEntryModels, defaultAgentId);
      }
      if (agentSpecificRefs.length > 0) {
        const pinned = pinRemovedGoogleRefsInModelsMap({
          rawRefs: agentSpecificRefs,
          targetModels: currentEntryModels,
          aliases,
          configuredPins: entryConfiguredPins,
          scopeLabel: `${scopePrefix}.models`,
          reason: 'to preserve prior "adaptive" behavior for this agent route',
          agentId: effectiveAgentId,
          resolveRoute,
          changes,
        });
        if (pinned) {
          nextEntry.models = pinned;
          changed = true;
        }
      }
    }
    return { nextEntry, changed };
  };

  let nextEntries: Record<string, unknown> | undefined;
  let entriesChanged = false;
  const entriesRecord = asObjectRecord(agents.entries);
  if (entriesRecord) {
    nextEntries = { ...entriesRecord };
    for (const [agentId, entry] of Object.entries(entriesRecord)) {
      const migrated = migrateAgentEntry(entry, `agents.entries.${agentId}`, agentId);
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
      const agentId = typeof id === "string" && id.trim() ? id.trim() : undefined;
      const label = agentId ?? String(index);
      const migrated = migrateAgentEntry(entry, `agents.list[${label}]`, agentId);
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
      // SAFETY: the repair retains the input config shape and only replaces migrated agent settings.
    } as OpenClawConfig,
    changes,
  };
}

export async function repairGoogleAdaptiveConfig(
  cfg: OpenClawConfig,
  options?: { env?: NodeJS.ProcessEnv; deferForFormerStores?: boolean },
): Promise<{ config: OpenClawConfig; changes: string[]; warnings?: string[] }> {
  const agents = asObjectRecord(cfg.agents);
  if (!agents || !hasAnyAdaptiveConfigCandidate(agents)) {
    return { config: cfg, changes: [] };
  }
  const env = options?.env ?? process.env;
  await prepareProviderModelPolicySurfaces();
  const agentIds = new Set<string>();
  const soleAgentId = tryResolveAmbientOwnerAgentId(cfg);
  if (soleAgentId) {
    agentIds.add(soleAgentId);
  }
  const entries = asObjectRecord(agents.entries);
  if (entries) {
    for (const agentId of Object.keys(entries)) {
      agentIds.add(agentId);
    }
  }
  if (Array.isArray(agents.list)) {
    for (const entry of agents.list) {
      const id = asObjectRecord(entry)?.id;
      if (typeof id === "string" && id.trim()) {
        agentIds.add(id.trim());
      }
    }
  }
  const authStores = await preloadGoogleAdaptiveAuthStores(cfg, env, agentIds);
  const resolveRoute = createGoogleAdaptiveRouteResolver({ cfg, env, authStores });
  const migration = migrateGoogleAdaptiveConfig({ cfg, resolveRoute });
  if (migration.changes.length === 0) {
    return migration;
  }
  if (
    options?.deferForFormerStores ||
    isUpdatePackageSwapInProgress(env) ||
    isPostCoreConvergencePass(env)
  ) {
    const formerStores = resolveDoctorModelSessionTargets(cfg, env)
      .filter((target) => target.formerDirectory && fs.existsSync(target.storePath))
      .map((target) => target.storePath);
    if (formerStores.length > 0) {
      return {
        config: cfg,
        changes: [],
        warnings: [
          `Kept "adaptive" thinking for Google models in the config: sessions in ${formerStores.join(", ")}, under a former agent directory, can still inherit it. Run openclaw doctor --fix to check those sessions and finish the migration.`,
        ],
      };
    }
  }
  const { listDeferredGoogleAdaptiveStores } = await import("./codex-route-session-repair.js");
  const deferredStores = await listDeferredGoogleAdaptiveStores({
    cfg: migration.config,
    preMigrationCfg: cfg,
    env,
  });
  return deferredStores.length === 0
    ? migration
    : {
        config: cfg,
        changes: [],
        warnings: [
          `Kept "adaptive" thinking for Google models in the config: sessions in ${deferredStores.join(", ")} still inherit it, and Doctor cannot update that database because it is under a former agent directory and has outdated session keys. Other repairs continue. To finish the migration, back up that agent directory, move it out of the state directory, and rerun openclaw doctor --fix.`,
        ],
      };
}
