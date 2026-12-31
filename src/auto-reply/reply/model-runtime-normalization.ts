import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core";
import {
  isDefaultAgentRuntimeId,
  normalizeOptionalAgentRuntimeId,
} from "../../agents/agent-runtime-id.js";
import { resolveAgentHarnessPolicy } from "../../agents/harness/policy.js";
import type { AgentHarnessImplementation } from "../../agents/harness/types.js";
import { findSelectedCatalogEntry } from "../../agents/model-catalog-lookup.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import {
  prepareProvisionalModelProfile,
  resolveModelProfileSelection,
} from "../../agents/model-profile-selection.js";
import type { PreparedCandidateModelProfile } from "../../agents/model-profile.types.js";
import { resolveCliRuntimeExecutionProvider } from "../../agents/model-runtime-aliases.js";
import {
  findNormalizedProviderKey,
  normalizeModelRef,
  normalizeProviderId,
} from "../../agents/model-selection.js";
import { RUNTIME_MODEL_VISIBILITY_NORMALIZATION } from "../../agents/model-visibility-policy.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { workerInferenceMetadata } from "../../gateway/worker-environments/inference-placement.js";
import { getCurrentPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-snapshot.js";
import {
  isManifestPluginAvailableForControlPlane,
  loadManifestMetadataSnapshot,
} from "../../plugins/manifest-contract-eligibility.js";
import { resolveActiveFallbackModel } from "../../status/fallback-notice-state.js";
import { resolveModelRuntimeDirective } from "./directive-handling.model-runtime.js";
import type { HandleDirectiveOnlyParams } from "./directive-handling.params.js";

export function normalizeRuntimeChoiceId(runtime: string | undefined): string {
  const normalized = normalizeLowercaseStringOrEmpty(runtime);
  return !normalized || normalized === "auto" || normalized === "default" ? "openclaw" : normalized;
}

export type RuntimeModelNormalization = NonNullable<Parameters<typeof normalizeModelRef>[2]>;

export function resolveRuntimeNormalization(cfg: OpenClawConfig): RuntimeModelNormalization {
  return {
    ...RUNTIME_MODEL_VISIBILITY_NORMALIZATION,
    manifestPlugins: getCurrentPluginMetadataSnapshot({
      config: cfg,
      allowWorkspaceScopedSnapshot: true,
    }),
  };
}

export async function resolveFallbackThinkingPolicy(
  params: Parameters<typeof resolveActiveFallbackModel>[0] & {
    agentId: string;
    sessionKey?: string;
    sessionEntry?: SessionEntry;
    catalog?: ModelCatalogEntry[];
    resolveThinkingCatalog?: HandleDirectiveOnlyParams["resolveThinkingCatalog"];
  },
) {
  const fallback = resolveActiveFallbackModel({ ...params, entry: params.sessionEntry });
  if (!fallback) {
    return undefined;
  }
  const loaded = await params.resolveThinkingCatalog?.(fallback);
  const catalog = loaded?.length ? [...loaded, ...(params.catalog ?? [])] : params.catalog;
  const row = findSelectedCatalogEntry({ ...fallback, catalog });
  const agentRuntime = resolveEffectiveAgentRuntime({
    cfg: params.config,
    provider: fallback.provider,
    modelId: fallback.model,
    modelApi: row?.api,
    modelBaseUrl: row?.baseUrl,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    sessionEntry: params.sessionEntry,
  });
  return { ...fallback, catalog, agentRuntime, row };
}

export { findSelectedCatalogEntry };

// Directive queries can run before turn preparation. Project a named default
// against the selected row without choosing a profile for a pinned harness.
export function prepareReplyThinkingProfile(params: {
  cfg: OpenClawConfig;
  agentId: string;
  provider: string;
  model: string;
  agentRuntime: string;
  sessionEntry?: SessionEntry;
  row?: ModelCatalogEntry;
  previous?: PreparedCandidateModelProfile;
}) {
  if (!params.previous) {
    const selection = resolveModelProfileSelection(params.cfg, params.agentId);
    const id = selection?.agent ?? selection?.defaults;
    if (!id || id === "auto") {
      return undefined;
    }
  }
  return prepareProvisionalModelProfile({
    config: params.cfg,
    agentId: params.agentId,
    sessionEntry: params.sessionEntry,
    provider: params.provider,
    modelId: params.model,
    runtime: params.agentRuntime,
    wireModelId: params.row?.id,
    selectedModel: params.row,
    modelParams: params.row?.params,
    previous: params.previous,
    policy: params.previous?.policy,
  });
}

export function isKnownModelSelectionProvider(params: {
  cfg: OpenClawConfig;
  provider: string;
  catalog: readonly ModelCatalogEntry[];
}): boolean {
  const provider = normalizeProviderId(params.provider);
  if (
    findNormalizedProviderKey(params.cfg.models?.providers, provider) ||
    params.catalog.some((entry) => normalizeProviderId(entry.provider) === provider)
  ) {
    return true;
  }
  const snapshot = loadManifestMetadataSnapshot({ config: params.cfg });
  return snapshot.plugins.some(
    (plugin) =>
      plugin.providers.some((id) => normalizeProviderId(id) === provider) &&
      isManifestPluginAvailableForControlPlane({ snapshot, plugin, config: params.cfg }),
  );
}

/**
 * A required worker-inference device profile moves provider access to the node:
 * the required placement checks the node's model and credentials before the turn
 * runs, so Gateway credentials do not decide selection. Explicit Gateway account
 * pins, optional profiles, and Gateway inference keep Gateway checks.
 */
export function isProviderAuthOwnedByRequiredWorker(params: {
  cfg: OpenClawConfig;
  authProfileOverride?: string;
}): boolean {
  if (params.authProfileOverride?.trim()) {
    return false;
  }
  const requiredProfile = params.cfg.cloudWorkers?.requiredProfile;
  const workerProfile = requiredProfile
    ? params.cfg.cloudWorkers?.profiles?.[requiredProfile]
    : undefined;
  return Boolean(
    workerProfile &&
    workerInferenceMetadata({ providerId: workerProfile.provider, profileSnapshot: workerProfile })
      .inference,
  );
}
export async function prepareModelSelectionRuntime(params: {
  cfg: OpenClawConfig;
  agentId: string;
  workspaceDir?: string;
  provider: string;
  previousProvider?: string;
  model: string;
  previousModel?: string;
  catalog: readonly ModelCatalogEntry[];
  rawRuntime?: string;
  hydrateThinkingCatalog?: boolean;
  prepareNativeCatalog?: <T>(operation: () => Promise<T>) => Promise<T>;
  thinkingPolicyRequired?: boolean;
  profileOverride?: string;
  profileSelection?: { accountOnly: boolean; catalogResources: AsyncDisposableStack };
  sessionEntry?: Pick<
    SessionEntry,
    | "agentRuntimeOverride"
    | "agentRuntimeOverrideSource"
    | "authProfileOverride"
    | "authProfileOverrideSource"
    | "authProfileOverrideCompactionCount"
    | "modelProvider"
    | "providerOverride"
  >;
}): Promise<
  | {
      status: "ready";
      catalog: ModelCatalogEntry[];
      runtime: Exclude<ReturnType<typeof resolveModelRuntimeDirective>, { kind: "invalid" }>;
      validateRuntimeSelection?: () => string | undefined;
      harness?: AgentHarnessImplementation;
    }
  | {
      status: "rejected";
      reason: "invalid-runtime" | "unknown-provider";
      message: string;
      retryable?: true;
    }
> {
  const runtimeSelection = resolveModelRuntimeDirective(params);
  if (runtimeSelection.kind === "invalid") {
    return { status: "rejected", reason: "invalid-runtime", message: runtimeSelection.errorText };
  }
  let runtime = runtimeSelection;
  const accountEntry = params.profileOverride
    ? {
        ...params.sessionEntry,
        providerOverride: params.provider,
        modelProvider: params.provider,
        authProfileOverride: params.profileOverride,
        authProfileOverrideSource: "user" as const,
      }
    : params.sessionEntry;
  const sessionEntry =
    runtime.kind === "clear"
      ? {
          ...accountEntry,
          agentRuntimeOverride: undefined,
          agentRuntimeOverrideSource: undefined,
        }
      : accountEntry;
  const selected = findSelectedCatalogEntry(params);
  if (!isKnownModelSelectionProvider(params)) {
    return {
      status: "rejected",
      reason: "unknown-provider",
      message: `Unknown provider "${params.provider}". Use /models to list providers.`,
    };
  }
  let validateRuntimeSelection: (() => string | undefined) | undefined;
  let harness: AgentHarnessImplementation | undefined;
  let inheritedCliRuntime: string | undefined;
  const savedRuntime =
    runtime.kind === "unchanged"
      ? normalizeOptionalAgentRuntimeId(sessionEntry?.agentRuntimeOverride)
      : undefined;
  const requestedRuntime =
    runtime.kind === "set"
      ? runtime.runtime
      : isDefaultAgentRuntimeId(savedRuntime)
        ? undefined
        : savedRuntime;
  let needsRuntimeChoice = requestedRuntime !== undefined;
  const runtimeFacts = {
    agentId: params.agentId,
    provider: params.provider,
    modelId: params.model,
    modelApi: selected?.api,
    modelBaseUrl: selected?.baseUrl,
  };
  const effectiveRuntime =
    runtime.kind === "set"
      ? runtime.runtime
      : resolveEffectiveAgentRuntime({ ...runtimeFacts, cfg: params.cfg, sessionEntry });
  const resettingProfileRuntime = Boolean(
    params.profileSelection && params.rawRuntime && runtime.kind === "clear",
  );
  if (!params.rawRuntime || resettingProfileRuntime) {
    const policy = resolveAgentHarnessPolicy({ ...runtimeFacts, config: params.cfg });
    if (!sessionEntry?.agentRuntimeOverride) {
      const cliRuntimeFor = (authProfileId?: string) =>
        resolveCliRuntimeExecutionProvider({
          cfg: params.cfg,
          agentId: params.agentId,
          provider: params.provider,
          modelId: params.model,
          authProfileId,
        });
      inheritedCliRuntime = cliRuntimeFor(sessionEntry?.authProfileOverride);
      if (params.profileSelection?.accountOnly) {
        const currentRuntime = cliRuntimeFor(params.sessionEntry?.authProfileOverride);
        if ((currentRuntime ?? effectiveRuntime) !== (inheritedCliRuntime ?? effectiveRuntime)) {
          return {
            status: "rejected",
            reason: "invalid-runtime",
            message:
              "Switching accounts would change the runtime. Choose the model, account and runtime together with /model <provider/model>@<profile-id> --runtime <runtime> -s.",
          };
        }
      }
    }
    needsRuntimeChoice ||= Boolean(
      selected?.nativeRuntime ||
      effectiveRuntime !== "openclaw" ||
      inheritedCliRuntime ||
      (policy.forcedByEnvironment && policy.runtime !== "openclaw"),
    );
  }
  if (
    requestedRuntime === "openclaw" &&
    isProviderAuthOwnedByRequiredWorker({
      cfg: params.cfg,
      authProfileOverride: sessionEntry?.authProfileOverride,
    })
  ) {
    needsRuntimeChoice = false;
  }
  if (needsRuntimeChoice || params.profileSelection) {
    const keepRuntime =
      !needsRuntimeChoice || params.profileSelection?.accountOnly || resettingProfileRuntime;
    const { preparePublishedModelRuntimeChoice } =
      await import("../../agents/model-runtime-choice.js");
    const choice = await preparePublishedModelRuntimeChoice({
      ...params,
      sessionEntry,
      runtimeId: keepRuntime ? (inheritedCliRuntime ?? effectiveRuntime) : requestedRuntime,
      requiredAuthProfileId: params.profileSelection ? params.profileOverride : undefined,
      catalogResources: params.profileSelection?.catalogResources,
      preferredRuntimeId: inheritedCliRuntime,
    });
    if (choice.kind === "unavailable") {
      return {
        status: "rejected",
        reason: "invalid-runtime",
        message: choice.message,
        ...(choice.retryable ? { retryable: true } : {}),
      };
    }
    validateRuntimeSelection = choice.validate;
    harness = choice.harness;
    if (!keepRuntime) {
      runtime = {
        kind: "set",
        runtime: choice.runtimeId,
        ...(runtimeSelection.kind === "clear" && !runtimeSelection.preserveConsent
          ? { replace: true }
          : {}),
        ...(runtimeSelection.kind === "set" && runtimeSelection.source
          ? { source: runtimeSelection.source }
          : {}),
      };
    }
  }
  const agentRuntime =
    runtime.kind === "set" ? runtime.runtime : (inheritedCliRuntime ?? effectiveRuntime);
  let hydratedSelection: ModelCatalogEntry | undefined;
  const needsThinkingObservation =
    params.thinkingPolicyRequired !== false ||
    agentRuntime !== "openclaw" ||
    !selected ||
    (selected.nativeRuntime !== undefined && selected.nativeRuntime !== "openclaw");
  if (
    params.hydrateThinkingCatalog !== false &&
    params.cfg.plugins?.enabled !== false &&
    needsThinkingObservation
  ) {
    const { loadProviderScopedThinkingCatalog } =
      await import("../../agents/model-catalog.runtime.js");
    const catalog = await loadProviderScopedThinkingCatalog({
      config: params.cfg,
      agentId: params.agentId,
      provider: params.provider,
      model: params.model,
      agentRuntime,
      workspaceDir: params.workspaceDir,
    });
    hydratedSelection = findSelectedCatalogEntry({ ...params, catalog });
  }
  return {
    status: "ready",
    runtime,
    validateRuntimeSelection,
    harness,
    catalog: hydratedSelection
      ? [hydratedSelection, ...params.catalog.filter((entry) => entry !== selected)]
      : [...params.catalog],
  };
}

function modelCatalogEntryKey(entry: Pick<ModelCatalogEntry, "provider" | "id">): string {
  return JSON.stringify([entry.provider.trim(), entry.id.trim()]);
}

export function mergePreparedConfiguredCatalog(params: {
  configured: ModelCatalogEntry[];
  prepared?: readonly ModelCatalogEntry[];
}): ModelCatalogEntry[] {
  if (!params.prepared?.length) {
    return params.configured;
  }
  const mergedByKey = new Map(
    params.configured.map((entry) => [modelCatalogEntryKey(entry), entry]),
  );
  for (const entry of params.prepared) {
    const key = modelCatalogEntryKey(entry);
    mergedByKey.set(key, { ...mergedByKey.get(key), ...entry });
  }
  return [...mergedByKey.values()];
}
