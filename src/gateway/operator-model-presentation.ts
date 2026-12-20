import { isDeepStrictEqual } from "node:util";
import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  AgentsListResult,
  ModelsListResult,
  ModelChoice,
} from "../../packages/gateway-protocol/src/index.js";
import type { ModelsListParams } from "../../packages/gateway-protocol/src/schema/model-catalog.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-operator-authority.types.js";
import { isDefaultAgentRuntimeId } from "../agents/agent-runtime-id.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import { listRegisteredAgentHarnesses } from "../agents/harness/registry.js";
import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { modelKey, type ModelRef } from "../agents/model-ref-shared.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection-config.js";
import {
  buildModelAliasIndex,
  resolveModelRefFromString,
} from "../agents/model-selection-shared.js";
import {
  allowsStoredModelOverride,
  createModelVisibilityPolicy,
} from "../agents/model-visibility-policy.js";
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
import { resolveSessionModelRef } from "../agents/session-model-ref.js";
import { readUtilityModelSetting } from "../agents/utility-model-setting.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-state.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { intersectOperatorScopes } from "../shared/operator-scope-compat.js";
import { isTranscriptOnlyOpenClawAssistantModel } from "../shared/transcript-only-openclaw-assistant.js";
import { resolveAgentSelectionPolicy } from "./agent-selection-policy.js";
import { resolveOperatorRolePolicy } from "./operator-role-policy.js";
import { SerializedJsonArray } from "./serialized-json.js";
import type {
  ChatMetadataResult,
  ChatMetadataReadParams,
} from "./server-methods/chat-metadata-contract.js";
import { resolveSessionCatalogRuntime } from "./server-methods/chat-metadata-session-projection.js";
import type { GatewayClient, GatewayRequestContext } from "./server-methods/types.js";
import { projectModelFastModeCatalog } from "./session-fast-mode-presentation.js";
import { getSessionDefaults } from "./session-utils-model.js";
import type { GatewaySessionRow, GatewaySessionsDefaults } from "./session-utils.types.js";

function projectReplacementRuntime(row: ModelChoice, runtime: string): ModelChoice {
  if (row.agentRuntime?.id === runtime) {
    return row;
  }
  const choices = row.runtimeChoices;
  const index = choices?.findIndex((choice) => choice.agentRuntime.id === runtime) ?? -1;
  const selected = choices?.[index];
  if (!choices || !selected) {
    return { ...row, available: false, unavailableReason: "unsupported-runtime" };
  }
  return {
    ...row,
    runtimeChoices: choices.with(index, {
      ...selected,
      agentRuntime: { ...selected.agentRuntime, source: "session" },
    }),
  };
}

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
    sessionEntry?: ChatMetadataReadParams["sessionEntry"];
    turnModel?: ChatMetadataReadParams["turnModel"];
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
      ? presentation.forAgent(
          scope.agentId,
          scope.catalog,
          {
            sessionEntry: scope.sessionEntry,
            turnModel:
              scope.turnModel ??
              (input.sessionInfo?.modelProvider && input.sessionInfo.model
                ? { provider: input.sessionInfo.modelProvider, model: input.sessionInfo.model }
                : undefined),
          },
          result.metadata?.modelSelectionPolicy,
        )
      : undefined;
  return {
    ...result,
    ...(result.defaults && policy ? { defaults: policy.defaults(result.defaults) } : {}),
    ...(result.metadata && policy ? { metadata: policy.metadata(result.metadata) } : {}),
    ...(result.sessionInfo ? { sessionInfo: presentation.session(result.sessionInfo) } : {}),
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

export function prepareOperatorModelPresentation(params: {
  cfg: OpenClawConfig;
  policyConfig: OpenClawConfig;
  client: GatewayClient | null;
  metadataSnapshot?: PluginMetadataSnapshot | null;
}) {
  const { cfg, policyConfig, client } = params;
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
    forAgent(
      agentId: string,
      catalog: ModelCatalogEntry[] = [],
      session?: Pick<ChatMetadataReadParams, "sessionEntry" | "turnModel">,
      agentPolicy?: ModelsListResult["modelSelectionPolicy"],
    ) {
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
      const sessionEntry = session?.sessionEntry;
      let manualPolicy: ReturnType<typeof createModelVisibilityPolicy> | undefined;
      const visibility = () =>
        (manualPolicy ??= createModelVisibilityPolicy({
          ...normalization,
          catalog,
          defaultProvider: configuredDefault?.provider ?? DEFAULT_PROVIDER,
          ...(configuredDefault ? { defaultModel: configuredDefault } : {}),
        }));
      const channel = session?.turnModel?.channelSelection;
      const effectivePolicy =
        agentPolicy ??
        (session?.turnModel && (channel || visibility().hasProviderWildcards)
          ? resolveAgentSelectionPolicy(visibility(), channel ?? configuredDefault)
          : undefined);
      const automaticDefault = effectivePolicy
        ? (parseProviderModelRef(effectivePolicy.defaultModel ?? "") ?? undefined)
        : configuredDefault;
      const resolveAllowedModel = (requested: ModelRef | undefined) => {
        const probe = session?.turnModel;
        if (probe?.unsupportedChat) {
          return undefined;
        }
        const model =
          probe?.probeFallback &&
          requested?.provider === probe.provider &&
          requested.model === probe.model &&
          !policy.allows(probe)
            ? probe.probeFallback
            : requested;
        const initial =
          model &&
          !sessionEntry?.modelSelectionLocked &&
          !allowsStoredModelOverride(visibility(), model, sessionEntry)
            ? automaticDefault
            : model;
        if (!initial && effectivePolicy) {
          return undefined;
        }
        return resolveOperatorModelDefault({
          ...normalization,
          policy,
          model: initial,
          allows: (ref) => visibility().allows(ref),
        });
      };
      const saved =
        session?.turnModel ??
        (sessionEntry?.modelOverride
          ? resolveSessionModelRef(cfg, sessionEntry, agentId, { allowPluginNormalization: false })
          : undefined);
      const savedModelDenied =
        saved &&
        (!policy.allows(saved) ||
          (!sessionEntry?.modelSelectionLocked &&
            !allowsStoredModelOverride(visibility(), saved, sessionEntry)));
      const defaultModel =
        savedModelDenied && sessionEntry?.modelSelectionLocked
          ? undefined
          : resolveAllowedModel(savedModelDenied ? saved : automaticDefault);
      const runtime =
        savedModelDenied && defaultModel
          ? resolveSessionCatalogRuntime(sessionEntry, {
              cfg,
              provider: defaultModel.provider,
            })
          : undefined;
      const sessionModels = (rows: ModelChoice[], includeSelection: boolean) => {
        const visible = filterModels(rows);
        if (
          includeSelection &&
          saved &&
          !savedModelDenied &&
          !session?.turnModel?.unsupportedChat &&
          (sessionEntry?.modelOverride || session?.turnModel?.inherited) &&
          !visible.some((row) => row.provider === saved.provider && row.id === saved.model)
        ) {
          visible.push({
            provider: saved.provider,
            id: saved.model,
            name: saved.model,
            available: false,
          });
        }
        if (!defaultModel || !runtime || isDefaultAgentRuntimeId(runtime)) {
          return visible;
        }
        return visible.map((row) =>
          row.provider === defaultModel.provider && row.id === defaultModel.model
            ? projectReplacementRuntime(row, runtime)
            : row,
        );
      };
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
        resolveAllowedModel,
        catalog(
          result: ModelsListResult,
          request?: Pick<ModelsListParams, "view" | "provider">,
        ): ModelsListResult {
          const { utilityModel: selectedUtilityModel, ...catalogResult } = result;
          const visibleUtilitySelection =
            !selectedUtilityModel?.modelRef || allowedReference(selectedUtilityModel.modelRef)
              ? projectUtilitySelection(result)
              : undefined;
          const models = sessionModels(
            result.models,
            request?.view === "configured" && !request.provider,
          );
          const decisionModels = result.decisionModels && filterModels(result.decisionModels);
          const utilityModel = result.defaultModels?.automaticUtilityModel
            ? allowedReference(result.defaultModels.automaticUtilityModel)
            : undefined;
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
            ...(result.models ? { models: sessionModels(result.models, true) } : {}),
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
