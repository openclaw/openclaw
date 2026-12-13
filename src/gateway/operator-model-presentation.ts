import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  AgentsListResult,
  ModelsListResult,
  ModelChoice,
} from "../../packages/gateway-protocol/src/index.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-operator-authority.types.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import { listRegisteredAgentHarnesses } from "../agents/harness/registry.js";
import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { modelKey } from "../agents/model-ref-shared.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection-config.js";
import {
  buildModelAliasIndex,
  resolveModelRefFromString,
} from "../agents/model-selection-shared.js";
import { createModelVisibilityPolicy } from "../agents/model-visibility-policy.js";
import {
  isOperatorAccessProgramAllowed,
  resolveAgentHarnessOperatorPolicyError,
} from "../agents/operator-access-program.js";
import {
  prepareOperatorModelPolicy,
  readOperatorModelPolicyMembership,
  resolveOperatorModelDefault,
} from "../agents/operator-model-policy.js";
import type { PreparedOperatorModelPolicy } from "../agents/operator-model-policy.types.js";
import { readUtilityModelSetting } from "../agents/utility-model-setting.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-state.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { intersectOperatorScopes } from "../shared/operator-scope-compat.js";
import { isTranscriptOnlyOpenClawAssistantModel } from "../shared/transcript-only-openclaw-assistant.js";
import { resolveOperatorRolePolicy } from "./operator-role-policy.js";
import { SerializedJsonArray } from "./serialized-json.js";
import type { ChatMetadataResult } from "./server-methods/chat-metadata-contract.js";
import type { GatewayClient, GatewayRequestContext } from "./server-methods/types.js";
import { projectModelFastModeCatalog } from "./session-fast-mode-presentation.js";
import { getSessionDefaults } from "./session-utils-model.js";
import type { GatewaySessionRow, GatewaySessionsDefaults } from "./session-utils.types.js";

function hasThinkingDefaultChange(previous: OpenClawConfig, next: OpenClawConfig): boolean {
  return (
    previous.agents?.defaults?.thinkingDefault !== next.agents?.defaults?.thinkingDefault ||
    Object.entries(next.agents?.entries ?? {}).some(
      ([id, settings]) =>
        settings.thinkingDefault !== previous.agents?.entries?.[id]?.thinkingDefault,
    )
  );
}

function serializeModelSelectionConfig(config: OpenClawConfig): string {
  const { defaults, entries } = config.agents ?? {};
  const agentSettings = new Set<unknown>([defaults, ...Object.values(entries ?? {})]);
  // Preserve the order of other fields, including aliases with last-wins semantics.
  return JSON.stringify(config, function (this: unknown, key, value: unknown) {
    return key === "thinkingDefault" && agentSettings.has(this) ? undefined : value;
  });
}

/**
 * Inventory/auth changes do not retire choices; changed selection authority does.
 * Commit listeners pass the published inventory; reload's lease cache cannot see it.
 */
export function modelSelectionPoliciesMatch(
  previous: OpenClawConfig,
  next: OpenClawConfig,
  publishedMetadata?: PluginMetadataSnapshot,
): boolean {
  if (
    (previous.models?.mode ?? "merge") !== (next.models?.mode ?? "merge") ||
    !isDeepStrictEqual(previous.gateway?.roles, next.gateway?.roles)
  ) {
    return false;
  }
  if (
    previous === next ||
    (hasThinkingDefaultChange(previous, next) &&
      serializeModelSelectionConfig(previous) === serializeModelSelectionConfig(next))
  ) {
    return true;
  }
  const manifestPlugins = publishedMetadata ?? getGatewayPluginMetadataSnapshot() ?? [];
  for (const role of Object.values(next.gateway?.roles?.definitions ?? {})) {
    const before = prepareOperatorModelPolicy({
      cfg: previous,
      policy: role.modelPolicy,
      manifestPlugins,
    });
    const after = prepareOperatorModelPolicy({
      cfg: next,
      policy: role.modelPolicy,
      manifestPlugins,
    });
    if (readOperatorModelPolicyMembership(before) !== readOperatorModelPolicyMembership(after)) {
      return false;
    }
  }
  const { entries: previousEntries = {}, ...previousAgents } = previous.agents ?? {};
  const { entries: nextEntries = {}, ...nextAgents } = next.agents ?? {};
  // A named agent's policy reads only shared config and its own entry; roster order
  // decides duplicate normalized ids. The implicit default reads the whole roster.
  // Compare serialized order: duplicate model aliases resolve last-wins.
  const sameInputs = (before: unknown, after: unknown) =>
    JSON.stringify(before) === JSON.stringify(after);
  const sharedInputsMatch = sameInputs(
    { ...previous, agents: { ...previousAgents, entries: Object.keys(previousEntries) } },
    { ...next, agents: { ...nextAgents, entries: Object.keys(nextEntries) } },
  );
  const agentIds = new Set([
    undefined,
    ...Object.keys(previousEntries),
    ...Object.keys(nextEntries),
  ]);
  for (const agentId of agentIds) {
    if (
      sharedInputsMatch &&
      agentId !== undefined &&
      sameInputs(previousEntries[agentId], nextEntries[agentId])
    ) {
      continue;
    }
    const policy = (cfg: OpenClawConfig) => {
      const model = resolveDefaultModelForAgent({ cfg, agentId, manifestPlugins });
      return createModelVisibilityPolicy({
        cfg,
        agentId,
        catalog: [],
        defaultProvider: model?.provider ?? DEFAULT_PROVIDER,
        defaultModel: model,
        manifestPlugins,
      });
    };
    const before = policy(previous);
    const after = policy(next);
    if (
      before.allowAny !== after.allowAny ||
      (!before.allowAny && !isDeepStrictEqual(before.allowedKeys, after.allowedKeys))
    ) {
      return false;
    }
  }
  return true;
}

type HistoricalModelFields = {
  model?: unknown;
  modelProvider?: unknown;
  modelDisplayName?: unknown;
  activeModel?: unknown;
  activeModelProvider?: unknown;
  contextBudgetStatus?: unknown;
};

/** History and startup share a final projection without changing any persisted session facts. */
export function projectOperatorModelRead<
  T extends {
    defaults?: GatewaySessionsDefaults;
    metadata?: ChatMetadataResult;
    sessionInfo?: GatewaySessionRow;
    kind?: string;
    messages?: unknown[] | SerializedJsonArray;
    message?: unknown;
  },
>(
  scope: {
    context: Pick<GatewayRequestContext, "getRuntimeConfig" | "getCommittedRuntimeConfig">;
    client: GatewayClient | null;
    agentId: string;
    catalog?: ModelCatalogEntry[];
  },
  input: T,
): T {
  const result = input.metadata
    ? { ...input, metadata: projectModelFastModeCatalog(input.metadata, scope.client) }
    : input;
  const cfg = scope.context.getRuntimeConfig();
  const presentation = prepareOperatorModelPresentation({
    cfg,
    policyConfig: scope.context.getCommittedRuntimeConfig?.() ?? cfg,
    client: scope.client,
  });
  if (!presentation || (!presentation.restrictsModels && !result.metadata)) {
    return result;
  }
  const policy =
    result.defaults || result.metadata
      ? presentation.forAgent(scope.agentId, scope.catalog)
      : undefined;
  return {
    ...result,
    ...(result.defaults && policy ? { defaults: policy.defaults(result.defaults) } : {}),
    ...(result.metadata && policy ? { metadata: policy.metadata(result.metadata) } : {}),
    ...(result.sessionInfo ? { sessionInfo: presentation.session(result.sessionInfo) } : {}),
    // Access-only metadata filtering must not decode and re-encode unchanged history.
    ...(result.messages && presentation.restrictsModels
      ? {
          messages:
            result.messages instanceof SerializedJsonArray && result.kind !== "delta"
              ? result.messages.mapIndexedRows(presentation.message)
              : (result.messages instanceof SerializedJsonArray
                  ? result.messages.materialize()
                  : result.messages
                ).map(result.kind === "delta" ? presentation.deltaMessage : presentation.message),
        }
      : {}),
    ...(Object.hasOwn(result, "message") ? { message: presentation.message(result.message) } : {}),
  };
}

/** Build after read preparation; responses consume current role and prepared metadata together. */
export function prepareOperatorModelPresentation(params: {
  cfg: OpenClawConfig;
  policyConfig: OpenClawConfig;
  client: GatewayClient | null;
  metadataSnapshot?: PluginMetadataSnapshot | null;
}) {
  const { cfg, policyConfig, client } = params;
  // Catalog facts retain their runtime owner; permissions exclude tentative config activation.
  const role = resolveOperatorRolePolicy(client, policyConfig);
  if (!role) {
    return undefined;
  }
  const metadataSnapshot =
    params.metadataSnapshot === undefined
      ? getGatewayPluginMetadataSnapshot()
      : params.metadataSnapshot;
  const manifestPlugins = metadataSnapshot ?? [];
  const policy = prepareOperatorModelPolicy({
    cfg: policyConfig,
    policy: role.modelPolicy,
    manifestPlugins,
  });
  const clientScopes = client?.connect.scopes ?? [];
  // Internal adapters may hold broader RPC scopes than the original requester.
  const scopes = intersectOperatorScopes(
    client?.internal?.operatorRunAuthority?.scopes ?? clientScopes,
    intersectOperatorScopes(clientScopes, role.scopes),
  );
  return prepareOperatorModelPolicyPresentation({
    cfg,
    policy,
    rolePolicy: role,
    scopes,
    metadataSnapshot,
  });
}

/** Same projection for a host-admitted requester without synthesizing a Gateway client. */
export function prepareOperatorModelPolicyPresentation(params: {
  cfg: OpenClawConfig;
  policy?: PreparedOperatorModelPolicy;
  rolePolicy?: Pick<NonNullable<AdmittedRunOperatorAuthority["rolePolicy"]>, "accessPrograms">;
  scopes?: readonly string[];
  metadataSnapshot?: PluginMetadataSnapshot | null;
}) {
  const { cfg, policy, rolePolicy, metadataSnapshot } = params;
  const accessPolicy = { rolePolicy, scopes: params.scopes ?? [] };
  if (!policy && !rolePolicy) {
    return undefined;
  }
  const manifestPlugins = metadataSnapshot ?? [];
  const projectAccess = <T extends Pick<ModelChoice, "availableAccessPrograms">>(entry: T): T =>
    entry.availableAccessPrograms
      ? {
          ...entry,
          availableAccessPrograms: {
            cyber: entry.availableAccessPrograms.cyber.filter((program) =>
              isOperatorAccessProgramAllowed(accessPolicy, program),
            ),
          },
        }
      : entry;
  const filterModels = <T extends ModelChoice>(models: T[]): T[] => {
    const harnesses = new Map(
      listRegisteredAgentHarnesses().map(({ harness }) => [harness.id, harness]),
    );
    const projectRuntime = <
      R extends Pick<ModelChoice, "agentRuntime" | "availableAccessPrograms">,
    >(
      entry: R,
    ): R => {
      const projected = projectAccess(entry);
      const harness = entry.agentRuntime && harnesses.get(entry.agentRuntime.id);
      return resolveAgentHarnessOperatorPolicyError(harness || undefined, {
        modelPolicy: policy,
        ...accessPolicy,
      })
        ? { ...projected, available: false, unavailableReason: "unsupported-runtime" }
        : projected;
    };
    const visible: T[] = [];
    for (const model of models) {
      if (policy && !policy.allows({ provider: model.provider, model: model.id })) {
        continue;
      }
      const projected = projectRuntime(model);
      const defaults = model.defaultModelRuntimes;
      visible.push(
        model.runtimeChoices || defaults
          ? {
              ...projected,
              ...(model.runtimeChoices
                ? { runtimeChoices: model.runtimeChoices.map(projectRuntime) }
                : {}),
              ...(defaults
                ? {
                    defaultModelRuntimes: {
                      base: projectRuntime(defaults.base),
                      alternatives: defaults.alternatives.map(projectRuntime),
                    },
                  }
                : {}),
            }
          : projected,
      );
    }
    return visible;
  };
  const projectUtilitySelection = (result: ModelsListResult) => {
    const selection = result.utilityModel;
    if (!selection?.modelRef) {
      return selection;
    }
    const { model, profile } = splitTrailingAuthProfile(selection.modelRef);
    const disclosedProfileId =
      result.accountSelection?.kind === "automatic"
        ? undefined
        : result.accountSelection?.authProfileId;
    return profile && profile !== disclosedProfileId
      ? { ...selection, modelRef: model }
      : selection;
  };
  const hidden = (provider: unknown, model: unknown) =>
    policy !== undefined &&
    (provider != null || model != null) &&
    (typeof provider !== "string" ||
      typeof model !== "string" ||
      !policy.allows({ provider, model }));
  // Variants belong to this exact immutable row; visibility is still evaluated on every read.
  const projectSession = <T extends HistoricalModelFields>(row: T, variants?: T[]): T => {
    const hideModel = hidden(row.modelProvider, row.model);
    const hideActiveModel = hidden(row.activeModelProvider, row.activeModel);
    const budget = asOptionalRecord(row.contextBudgetStatus);
    const hideBudget = budget && hidden(budget.provider, budget.model);
    if (!hideModel && !hideActiveModel && !hideBudget) {
      return row;
    }
    if (variants) {
      for (const existing of variants) {
        if (
          existing.modelProvider ===
            (hideModel && row.modelProvider != null ? undefined : row.modelProvider) &&
          existing.model === (hideModel && row.model != null ? undefined : row.model) &&
          existing.activeModelProvider ===
            (hideActiveModel && row.activeModelProvider != null
              ? undefined
              : row.activeModelProvider) &&
          existing.activeModel ===
            (hideActiveModel && row.activeModel != null ? undefined : row.activeModel) &&
          existing.contextBudgetStatus === (hideBudget ? undefined : row.contextBudgetStatus)
        ) {
          return existing;
        }
      }
    }
    const projected = { ...row };
    // Nulls clear merge-event state; omit identifiers without replacing those clearing facts.
    for (const field of ["modelProvider", "model", "modelDisplayName"] as const) {
      if (hideModel && projected[field] != null) {
        delete projected[field];
      }
    }
    for (const field of ["activeModelProvider", "activeModel"] as const) {
      if (hideActiveModel && projected[field] != null) {
        delete projected[field];
      }
    }
    if (hideBudget) {
      delete projected.contextBudgetStatus;
    }
    if (variants) {
      Object.freeze(projected);
      variants.push(projected);
    }
    return projected;
  };
  const projectMessage = (value: unknown): unknown => {
    const message = asOptionalRecord(value);
    if (
      !message ||
      message.role !== "assistant" ||
      isTranscriptOnlyOpenClawAssistantModel(message.provider, message.model) ||
      !hidden(message.provider, message.model)
    ) {
      return value;
    }
    const projected = { ...message };
    for (const field of ["provider", "model"] as const) {
      if (projected[field] != null) {
        delete projected[field];
      }
    }
    return projected;
  };

  return {
    restrictsModels: policy !== undefined,
    session: projectSession,
    message: projectMessage,
    deltaMessage(this: void, value: unknown): unknown {
      const envelope = asOptionalRecord(value);
      if (!envelope) {
        return value;
      }
      const session = asOptionalRecord(envelope.session);
      // Delta copies were budgeted before the last readiness await. Recheck all three
      // concrete disclosure sites at publication; removing fields only shrinks that budget.
      const projected = projectSession(envelope);
      const projectedSession = session ? projectSession(session) : session;
      const message = projectMessage(envelope.message);
      if (projected === envelope && projectedSession === session && message === envelope.message) {
        return value;
      }
      return {
        ...projected,
        ...(session ? { session: projectedSession } : {}),
        ...(Object.hasOwn(envelope, "message") ? { message } : {}),
      };
    },
    forAgent(agentId: string, catalog: ModelCatalogEntry[] = []) {
      // Access-only roles must not introduce model restrictions or change defaults.
      if (!policy) {
        return {
          catalog: (result: ModelsListResult): ModelsListResult => ({
            ...result,
            models: filterModels(result.models),
            ...(result.utilityModel ? { utilityModel: projectUtilitySelection(result) } : {}),
            ...(result.decisionModels
              ? { decisionModels: filterModels(result.decisionModels) }
              : {}),
          }),
          metadata: (result: ChatMetadataResult): ChatMetadataResult => ({
            ...result,
            ...(result.models ? { models: filterModels(result.models) } : {}),
          }),
          defaults: (defaults: GatewaySessionsDefaults) => defaults,
          agent: (row: AgentsListResult["agents"][number]) => row,
        };
      }
      const normalization = {
        cfg,
        agentId,
        manifestPlugins,
        allowManifestNormalization: true,
        allowPluginNormalization: false,
      };
      const configuredDefault = resolveDefaultModelForAgent(normalization);
      const selection = {
        ...normalization,
        defaultProvider: configuredDefault?.provider ?? DEFAULT_PROVIDER,
      };
      let aliasIndex: ReturnType<typeof buildModelAliasIndex> | undefined;
      const allowedReference = (raw: string) => {
        const ref = resolveModelRefFromString({
          ...selection,
          raw,
          aliasIndex: (aliasIndex ??= buildModelAliasIndex(selection)),
        })?.ref;
        return ref && policy.allows(ref) ? ref : undefined;
      };
      let manualPolicy: ReturnType<typeof createModelVisibilityPolicy> | undefined;
      const defaultModel = resolveOperatorModelDefault({
        ...normalization,
        policy,
        model: configuredDefault,
        allows: (ref) =>
          (manualPolicy ??= createModelVisibilityPolicy({
            ...normalization,
            catalog,
            defaultProvider: configuredDefault?.provider ?? DEFAULT_PROVIDER,
            ...(configuredDefault ? { defaultModel: configuredDefault } : {}),
          })).allows(ref),
      });
      const modelSelectionPolicy = {
        restricted: true as const,
        defaultModel: defaultModel ? modelKey(defaultModel.provider, defaultModel.model) : null,
      };
      const projectDefaults = (defaults: GatewaySessionsDefaults): GatewaySessionsDefaults => {
        if (!defaultModel) {
          return {
            model: null,
            modelProvider: null,
            contextTokens: null,
            ...(defaults.modelSelectionTarget
              ? { modelSelectionTarget: defaults.modelSelectionTarget }
              : {}),
          };
        }
        if (
          defaultModel.provider === defaults.modelProvider &&
          defaultModel.model === defaults.model
        ) {
          return defaults;
        }
        return {
          ...getSessionDefaults(cfg, catalog, {
            agentId,
            modelRef: defaultModel,
            metadataSnapshot,
            allowPluginNormalization: false,
            providerPolicySource: "active",
          }),
          ...(defaults.modelSelectionTarget
            ? { modelSelectionTarget: defaults.modelSelectionTarget }
            : {}),
        };
      };
      return {
        catalog(result: ModelsListResult): ModelsListResult {
          const { utilityModel: selectedUtilityModel, ...catalogResult } = result;
          const visibleUtilitySelection =
            !selectedUtilityModel?.modelRef || allowedReference(selectedUtilityModel.modelRef)
              ? projectUtilitySelection(result)
              : undefined;
          const models = filterModels(result.models);
          const decisionModels = result.decisionModels && filterModels(result.decisionModels);
          const utilityModel = result.defaultModels?.automaticUtilityModel
            ? allowedReference(result.defaultModels.automaticUtilityModel)
            : undefined;
          // The route describes the utility model in effect, so it is disclosed only
          // when this role may see that model.
          const utilitySetting = result.defaultModels?.utilityRuntime
            ? readUtilityModelSetting(cfg)
            : undefined;
          const utilityRuntimeVisible =
            utilitySetting?.kind === "auto"
              ? utilityModel !== undefined
              : utilitySetting?.kind === "explicit" &&
                allowedReference(utilitySetting.modelRef) !== undefined;
          const visibleProviders = new Set(models.map(({ provider }) => provider));
          for (const model of decisionModels ?? []) {
            visibleProviders.add(model.provider);
          }
          if (defaultModel) {
            visibleProviders.add(defaultModel.provider);
          }
          if (utilityModel) {
            visibleProviders.add(utilityModel.provider);
          }
          // The account-selection owner already limits credential locators to this reader.
          const disclosedProfileId =
            result.accountSelection?.kind === "automatic"
              ? undefined
              : result.accountSelection?.authProfileId;
          const providerOutcomes = (result.providerOutcomes ?? []).filter(
            ({ provider, profileId }) =>
              visibleProviders.has(provider) && (!profileId || profileId === disclosedProfileId),
          );
          return {
            ...catalogResult,
            models,
            ...(visibleUtilitySelection ? { utilityModel: visibleUtilitySelection } : {}),
            modelSelectionPolicy,
            pendingProviders: (result.pendingProviders ?? []).filter((provider) =>
              visibleProviders.has(provider),
            ),
            providerOutcomes,
            refreshFailed:
              result.refreshFailed === true &&
              providerOutcomes.some(({ status }) => status !== "ready"),
            ...(decisionModels ? { decisionModels } : {}),
            ...(result.defaultModels
              ? {
                  defaultModels: {
                    automaticUtilityModel: utilityModel
                      ? result.defaultModels.automaticUtilityModel
                      : null,
                    ...(utilityRuntimeVisible && result.defaultModels.utilityRuntime
                      ? { utilityRuntime: result.defaultModels.utilityRuntime }
                      : {}),
                  },
                }
              : {}),
          };
        },
        metadata(result: ChatMetadataResult): ChatMetadataResult {
          return {
            ...result,
            ...(result.models ? { models: filterModels(result.models) } : {}),
            modelSelectionPolicy,
          };
        },
        defaults: projectDefaults,
        agent(row: AgentsListResult["agents"][number]): AgentsListResult["agents"][number] {
          const {
            model: _model,
            utilityModel,
            agentRuntime: _runtime,
            thinkingLevels: _levels,
            thinkingOptions: _options,
            thinkingDefault: _thinking,
            // Resolved from the hidden model's params; the policy model has its own default.
            thinkingInheritedDefault: _inheritedThinking,
            ...identity
          } = row;
          const defaults = projectDefaults({
            model: null,
            modelProvider: null,
            contextTokens: null,
          });
          return {
            ...identity,
            model: {
              ...(modelSelectionPolicy.defaultModel
                ? { primary: modelSelectionPolicy.defaultModel }
                : {}),
              ...(row.model?.fallbacks
                ? { fallbacks: row.model.fallbacks.filter((ref) => allowedReference(ref)) }
                : {}),
            },
            ...(utilityModel && allowedReference(utilityModel) ? { utilityModel } : {}),
            agentRuntime: defaults.agentRuntime,
            thinkingLevels: defaults.thinkingLevels,
            thinkingOptions: defaults.thinkingOptions,
            thinkingDefault: defaults.thinkingDefault,
          };
        },
      };
    },
  };
}
