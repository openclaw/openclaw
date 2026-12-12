import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core";
import {
  isDefaultAgentRuntimeId,
  normalizeOptionalAgentRuntimeId,
} from "../../agents/agent-runtime-id.js";
import { resolveAgentHarnessPolicy } from "../../agents/harness/policy.js";
import type { AgentHarnessImplementation } from "../../agents/harness/types.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import { resolveCliRuntimeExecutionProvider } from "../../agents/model-runtime-aliases.js";
import {
  findNormalizedProviderKey,
  modelKey,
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
import { resolveModelRuntimeDirective } from "./directive-handling.model-runtime.js";

export function normalizeRuntimeChoiceId(runtime: string | undefined): string {
  const normalized = normalizeLowercaseStringOrEmpty(runtime);
  return !normalized || normalized === "auto" || normalized === "default" ? "openclaw" : normalized;
}

export type RuntimeModelNormalization = NonNullable<Parameters<typeof normalizeModelRef>[2]>;

/** Carries the Gateway-owned metadata snapshot through one model-selection run. */
export function resolveRuntimeNormalization(cfg: OpenClawConfig): RuntimeModelNormalization {
  return {
    ...RUNTIME_MODEL_VISIBILITY_NORMALIZATION,
    manifestPlugins: getCurrentPluginMetadataSnapshot({
      config: cfg,
      allowWorkspaceScopedSnapshot: true,
    }),
  };
}

export function findSelectedCatalogEntry(params: {
  catalog?: readonly ModelCatalogEntry[];
  provider: string;
  model: string;
}): ModelCatalogEntry | undefined {
  const normalizedProvider = normalizeProviderId(params.provider);
  const selectedKey = modelKey(normalizedProvider, params.model);
  // Literal IDs can share a display key; prefer the selected row before alias matching.
  return (
    params.catalog?.find(
      (entry) =>
        normalizeProviderId(entry.provider) === normalizedProvider &&
        entry.id.trim() === params.model.trim(),
    ) ?? params.catalog?.find((entry) => modelKey(entry.provider, entry.id) === selectedKey)
  );
}

/** Provider identity comes from authored routes or prepared/plugin metadata, not model inventory. */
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

/** Prepare runtime and capabilities for the selected route before any session mutation. */
export async function prepareModelSelectionRuntime(params: {
  cfg: OpenClawConfig;
  agentId: string;
  workspaceDir?: string;
  provider: string;
  previousProvider?: string;
  model: string;
  catalog: readonly ModelCatalogEntry[];
  rawRuntime?: string;
  hydrateThinkingCatalog?: boolean;
  prepareNativeCatalog?: <T>(operation: () => Promise<T>) => Promise<T>;
  /** Idle model-only host changes need no thinking policy refresh. */
  thinkingPolicyRequired?: boolean;
  profileOverride?: string;
  sessionEntry?: Pick<
    SessionEntry,
    | "agentRuntimeOverride"
    | "authProfileOverride"
    | "authProfileOverrideSource"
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
  | { status: "rejected"; reason: "invalid-runtime" | "unknown-provider"; message: string }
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
    runtime.kind === "clear" ? { ...accountEntry, agentRuntimeOverride: undefined } : accountEntry;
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
  let needsRuntimeChoice = runtime.kind === "set";
  const runtimeFacts = {
    agentId: params.agentId,
    provider: params.provider,
    modelId: params.model,
    modelApi: selected?.api,
    modelBaseUrl: selected?.baseUrl,
  };
  if (!params.rawRuntime) {
    const policy = resolveAgentHarnessPolicy({ ...runtimeFacts, config: params.cfg });
    const effectiveRuntime = resolveEffectiveAgentRuntime({
      ...runtimeFacts,
      cfg: params.cfg,
      sessionEntry,
    });
    // Discover a claiming CLI/native runtime even when the session carries a
    // stored override, so runtime-choice preparation can validate the stored
    // preference against current availability. The stored override is passed
    // as a pin below: it never silently switches to the discovered runtime.
    inheritedCliRuntime = resolveCliRuntimeExecutionProvider({
      cfg: params.cfg,
      agentId: params.agentId,
      provider: params.provider,
      modelId: params.model,
      authProfileId: sessionEntry?.authProfileOverride,
    });
    // Dual-route models may list the API row first; a native variant for the
    // same model must still go through runtime-choice preparation or the
    // stored/API runtime wins by default forever.
    const providerId = normalizeProviderId(params.provider);
    const hasNativeVariant = params.catalog.some(
      (entry) =>
        normalizeProviderId(entry.provider) === providerId &&
        entry.id.trim() === params.model.trim() &&
        entry.nativeRuntime !== undefined &&
        entry.nativeRuntime !== "openclaw",
    );
    // A model or provider runtime set in config (live: Muse models declare
    // agentRuntime "muse") must still validate a stored openclaw pin that
    // shadows it; otherwise the pin wins and the chat cannot run the model.
    const configuredRuntime =
      (policy.runtimeSource === "model" || policy.runtimeSource === "provider") &&
      policy.runtime !== "openclaw";
    needsRuntimeChoice = Boolean(
      selected?.nativeRuntime ||
      hasNativeVariant ||
      configuredRuntime ||
      effectiveRuntime !== "openclaw" ||
      inheritedCliRuntime ||
      (policy.forcedByEnvironment && policy.runtime !== "openclaw"),
    );
  }
  // Without an explicit non-openclaw runtime request, a required worker
  // profile keeps ownership of runtime selection (pinned or not): discovery
  // above must not route the turn through gateway credential validation when
  // the credentials correctly live on the worker.
  const noExplicitRuntimeChoice = runtime.kind !== "set" || runtime.runtime === "openclaw";
  if (noExplicitRuntimeChoice && !sessionEntry?.authProfileOverride) {
    const requiredProfile = params.cfg.cloudWorkers?.requiredProfile;
    const workerProfile = requiredProfile
      ? params.cfg.cloudWorkers?.profiles?.[requiredProfile]
      : undefined;
    // Mandatory worker-local turns validate provider access on the node.
    if (
      workerProfile &&
      workerInferenceMetadata({
        providerId: workerProfile.provider,
        profileSnapshot: workerProfile,
      }).inference
    ) {
      needsRuntimeChoice = false;
    }
  }
  if (needsRuntimeChoice) {
    const { preparePublishedModelRuntimeChoice } =
      await import("../../agents/model-runtime-choice.js");
    const storedRuntime =
      runtime.kind === "unchanged"
        ? normalizeOptionalAgentRuntimeId(sessionEntry?.agentRuntimeOverride)
        : undefined;
    // Session runtime compatibility accepts any registered harness for any
    // provider, so a native runtime pinned for another provider's model arrives
    // here. Pin only a runtime that can serve this model; any other stored
    // runtime stays a preference, so the incompatible pin is replaced.
    const storedRuntimeServesModel =
      storedRuntime === "openclaw" ||
      storedRuntime === inheritedCliRuntime ||
      params.catalog.some(
        (entry) =>
          normalizeProviderId(entry.provider) === normalizeProviderId(params.provider) &&
          entry.id.trim() === params.model.trim() &&
          entry.nativeRuntime === storedRuntime,
      );
    const choice = await preparePublishedModelRuntimeChoice({
      ...params,
      sessionEntry,
      runtimeId: runtime.kind === "set" ? runtime.runtime : undefined,
      // Stored "auto"/"default" rows mean "no preference" and stay unpinned.
      pinnedRuntimeId:
        !isDefaultAgentRuntimeId(storedRuntime) && storedRuntimeServesModel
          ? storedRuntime
          : undefined,
      // The pinned field is what forbids falling through to another runtime.
      preferredRuntimeId: storedRuntime ?? inheritedCliRuntime,
    });
    if (choice.kind === "unavailable") {
      return { status: "rejected", reason: "invalid-runtime", message: choice.message };
    }
    validateRuntimeSelection = choice.validate;
    harness = choice.harness;
    runtime = {
      kind: "set",
      runtime: choice.runtimeId,
      // The new provider may infer the same runtime after clearing the old pin.
      ...(runtimeSelection.kind === "clear" ? { replace: true } : {}),
      ...(runtimeSelection.kind === "set" && runtimeSelection.source
        ? { source: runtimeSelection.source }
        : {}),
    };
  }
  const agentRuntime =
    runtime.kind === "set"
      ? runtime.runtime
      : resolveEffectiveAgentRuntime({
          cfg: params.cfg,
          ...runtimeFacts,
          sessionEntry,
        });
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
    // The selected route owns its capabilities. A prepared default-provider row cannot
    // supply thinking or context metadata for an explicit cross-provider selection.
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

// Match catalog metadata by literal identity, not a potentially collapsed display key.
function modelCatalogEntryKey(entry: Pick<ModelCatalogEntry, "provider" | "id">): string {
  return JSON.stringify([entry.provider.trim(), entry.id.trim()]);
}

/** Retain prepared-only models while overlaying matching configured model metadata. */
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
  // Plugin-owned providers need not have authored models.providers rows. Keep
  // their prepared capabilities too; selection applies visibility after this merge.
  for (const entry of params.prepared) {
    const key = modelCatalogEntryKey(entry);
    mergedByKey.set(key, { ...mergedByKey.get(key), ...entry });
  }
  return [...mergedByKey.values()];
}
