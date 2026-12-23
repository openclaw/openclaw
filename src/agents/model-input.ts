import { createHash } from "node:crypto";
import {
  acceptsAudioBlocks,
  type ProviderModel,
  transportMedia,
} from "@openclaw/ai/provider-types";
import {
  createConfiguredProviderModelResolver,
  resolveMergedModelProviderConfig,
} from "../config/model-provider-config.js";
import { hasDefaultedInput } from "../config/model-provider-rows.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasOpenAICodexRecordingIdentity } from "../plugin-sdk/provider-openai-chatgpt-auth.js";
import type { PluginManifestRecord } from "../plugins/manifest-registry.js";
import { createProviderModelCatalogIdNormalizer } from "../plugins/provider-model-routes.js";
import { resolveBundledProviderPolicySurface } from "../plugins/provider-public-artifacts.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import type { readUnsentRecording } from "../sessions/user-turn-transcript-admission.js";
import { isDefaultAgentRuntimeId, OPENCLAW_AGENT_RUNTIME_ID } from "./agent-runtime-id.js";
import { resolvePublishedProfileCredential } from "./auth-profiles/published-credential.js";
import { resolveRuntimeAuthProfileAgentDir } from "./auth-profiles/runtime-scope.js";
import type { AuthProfileCredential } from "./auth-profiles/types.js";
import type { EmbeddedRunAttemptParams } from "./embedded-agent-runner/run/types.js";
import type { AgentHarnessPreparedAuthSupport, AgentHarnessRouteSupport } from "./harness/types.js";
import type { SelectedModelCredential } from "./model-auth-selected-credential.js";
import type { createModelCatalogDecisions } from "./model-catalog-decisions.js";
import { findSelectedCatalogEntry } from "./model-catalog-lookup.js";
import { selectModelCatalogRuntimeEntry } from "./model-catalog-view.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import { modelTransportRoutesPhysicallyMatch } from "./model-compat-catalog.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { nativeModelCatalogEntry } from "./native-owned-model.js";

const nativeCatalogProfile = Symbol.for("openclaw.internal.native-catalog-profile.v1");
const endpointInput = Symbol.for("openclaw.internal.endpoint-input.v1");

type ConfiguredModelRef = {
  cfg?: OpenClawConfig;
  provider: string;
  modelId: string;
  api?: string;
};

function providerInputResolver(cfg: OpenClawConfig | undefined, provider: string) {
  const providerConfig = resolveMergedModelProviderConfig(cfg, provider);
  const find = createConfiguredProviderModelResolver(
    providerConfig,
    provider,
    createProviderModelCatalogIdNormalizer(provider),
  );
  const normalize = providerConfig?.models?.length
    ? resolveBundledProviderPolicySurface(provider)?.normalizeConfig
    : undefined;
  return (modelId: string) => {
    const model = find(splitTrailingAuthProfile(modelId).model);
    const api = model?.api ?? providerConfig?.api;
    const baseUrl = model?.baseUrl ?? providerConfig?.baseUrl;
    const normalized =
      model && baseUrl && normalize
        ? normalize({ provider, providerConfig: { api, baseUrl, models: [] } })
        : undefined;
    return {
      api,
      baseUrl: normalized?.baseUrl ?? baseUrl,
      modalities: model?.input,
      authoredInput: model?.input !== undefined && !hasDefaultedInput(model),
    };
  };
}

function configuredInput(params: ConfiguredModelRef) {
  return providerInputResolver(params.cfg, params.provider)(params.modelId);
}

export function createConfiguredInputLookup(cfg: OpenClawConfig) {
  const resolvers = new Map<string, ReturnType<typeof providerInputResolver>>();
  return ({ provider, modelId }: ConfiguredModelRef) => {
    let resolve = resolvers.get(provider);
    if (!resolve) {
      resolve = providerInputResolver(cfg, provider);
      resolvers.set(provider, resolve);
    }
    return resolve(modelId);
  };
}

export function hasAuthoredInputWithoutAudio(params: {
  cfg?: OpenClawConfig;
  provider: string;
  modelId: string;
  route: RecordingRoute;
  lookup?: typeof configuredInput;
}): boolean {
  if (!params.cfg) {
    return false;
  }
  const endpoint = (params.lookup ?? configuredInput)({
    cfg: params.cfg,
    provider: params.provider,
    modelId: params.modelId,
    api: params.route.api,
  });
  return (
    endpoint.authoredInput &&
    modelTransportRoutesPhysicallyMatch(params.route, endpoint) &&
    endpoint.modalities?.includes("audio") !== true
  );
}

export function configuredModelSupportsNativeVideo(params: ConfiguredModelRef): boolean {
  const configured = configuredInput(params);
  return (
    transportMedia(params.api ?? configured.api)?.video === "configured" &&
    (configured.modalities?.includes("video") ?? false)
  );
}

type RecordingRoute = { api?: string; baseUrl?: string };

export function supportsRecordingRuntime(runtime: string): boolean {
  return runtime === OPENCLAW_AGENT_RUNTIME_ID || runtime === "codex";
}

const recordingAccount = Symbol.for("openclaw.internal.recording-account.v1");
const recordingAccountFor = Symbol.for("openclaw.internal.recording-account-for.v1");
type RecordingRouteSupport = AgentHarnessRouteSupport & {
  [recordingAccount]?: string;
  [recordingAccountFor]?: (config: OpenClawConfig) => string | undefined;
};

export function runtimeRejectsRecording(
  route: RecordingRouteSupport | undefined,
  selected: Pick<AgentHarnessPreparedAuthSupport, "source" | "requirement"> | undefined,
  profile: AuthProfileCredential | undefined,
  profileId: string | undefined,
  config: OpenClawConfig | undefined,
  agentDir: string | undefined,
): boolean {
  if (!route || !selected || selected.source === "harness" || selected.source === "none") {
    return false;
  }
  const requirement =
    config && route[recordingAccountFor]
      ? route[recordingAccountFor](config)
      : route[recordingAccount];
  if (requirement !== "chatgpt") {
    return false;
  }
  if (
    selected.requirement === "api-key" ||
    selected.source !== "profile" ||
    !profileId ||
    !profile
  ) {
    return true;
  }
  if (profile.type !== "token") {
    return !hasOpenAICodexRecordingIdentity(profile);
  }
  const { cred, published, refKey, degraded } = resolvePublishedProfileCredential(
    profile,
    profileId,
    resolveRuntimeAuthProfileAgentDir(agentDir),
    config?.secrets?.defaults,
  );
  return Boolean(degraded || (refKey && !published)) || !hasOpenAICodexRecordingIdentity(cred);
}

export function selectedRuntimeRejectsRecording(
  decisions: ReturnType<typeof createModelCatalogDecisions>,
  runtimeId: string,
  credential: SelectedModelCredential | undefined,
): boolean {
  if (!supportsRecordingRuntime(runtimeId)) {
    return false;
  }
  const harness = decisions.pluginRegistry?.agentHarnesses.find(
    (registration) => registration.pluginId === runtimeId && registration.harness.id === runtimeId,
  )?.harness;
  const profileId = credential?.source === "profile" ? credential.profileId : undefined;
  return runtimeRejectsRecording(
    harness?.routeSupport,
    credential,
    profileId ? decisions.authStore.profiles[profileId] : undefined,
    profileId,
    decisions.cfg,
    decisions.agentDir,
  );
}

export function nativeRuntimeRejectsAudio(
  variant: (ModelCatalogEntry & { [nativeCatalogProfile]?: string }) | undefined,
  route: RecordingRoute,
  profileId: string | undefined,
): boolean {
  return Boolean(
    variant?.nativeRuntime &&
    (variant[nativeCatalogProfile] === undefined || variant[nativeCatalogProfile] === profileId) &&
    (variant.inference?.audioInput === false ||
      (variant.input !== undefined && !variant.input.includes("audio"))) &&
    modelTransportRoutesPhysicallyMatch(route, variant),
  );
}

export function recordingDestinationRevision(
  target: RecordingRoute & {
    agentId: string;
    provider: string;
    model: string;
    runtime: string;
    profileId?: string;
  },
) {
  const { agentId, provider, model, runtime, profileId, api, baseUrl } = target;
  return createHash("sha256")
    .update(JSON.stringify([agentId, provider, model, runtime, profileId, api, baseUrl]))
    .digest("base64url");
}

export async function captureQueuedRecordingRevision(target: {
  config: OpenClawConfig;
  agentId: string;
  provider: string;
  model: string;
  runtime?: string | null;
  profileId?: string;
}) {
  const { config, agentId, provider, model, runtime, profileId } = target;
  if (runtime && !isDefaultAgentRuntimeId(runtime) && !supportsRecordingRuntime(runtime)) {
    return undefined;
  }
  const { getPublishedPreparedModelCatalogOwnerSnapshot, materializePreparedModelCatalogOwner } =
    await import("./prepared-model-catalog.js");
  const published = getPublishedPreparedModelCatalogOwnerSnapshot({ config, agentId });
  if (!published) {
    return undefined;
  }
  const owner = materializePreparedModelCatalogOwner(published);
  const { getPreparedModelRuntimeAuthStore, getPreparedModelRuntimeAuthMaterializations } =
    await import("./prepared-model-runtime-auth.js");
  const store = getPreparedModelRuntimeAuthStore(owner);
  if (!store) {
    return undefined;
  }
  const { prepareModelCatalogDecisions, resolveCatalogDecisionRuntime } =
    await import("./model-catalog-decisions.js");
  const decisions = await prepareModelCatalogDecisions({
    cfg: owner.config,
    agentId,
    agentDir: owner.agentDir,
    workspaceDir: owner.workspaceDir,
    snapshot: owner.modelCatalog,
    metadataSnapshot: owner.metadataSnapshot,
    preparedAuthStore: store,
    preparedRuntimeAuthModes: owner.authModes,
    preparedRuntimeAuthMaterializations: getPreparedModelRuntimeAuthMaterializations(owner),
    accountCatalog: owner.accountCatalog,
    pluginRegistry: owner.pluginRegistry,
    observationConfig: owner.observationConfig,
    isCurrent: owner.isCurrent,
    profileProvider: provider,
    preferredProfileId: profileId,
    pinnedProfileId: profileId,
  });
  const row = findSelectedCatalogEntry({ catalog: decisions.snapshot.entries, provider, model });
  if (!row || !decisions.isCurrent()) {
    return undefined;
  }
  const runtimeId =
    runtime && !isDefaultAgentRuntimeId(runtime)
      ? runtime
      : (resolveCatalogDecisionRuntime({
          cfg: owner.config,
          agentId,
          entry: row,
          evaluation: decisions.evaluateNative(row, decisions.evaluateEntry(row)),
          pluginRegistry: decisions.pluginRegistry,
          resolveOpenAIProviderRoutes: decisions.resolveOpenAIProviderRoutes,
        })?.id ?? OPENCLAW_AGENT_RUNTIME_ID);
  if (!supportsRecordingRuntime(runtimeId)) {
    return undefined;
  }
  const { entry, evaluation } = decisions.prepareRuntimeVariant(row, runtimeId)();
  const pin = decisions.pinnedProfileForEntry(entry);
  if (
    evaluation.availability === false ||
    (pin && pin !== evaluation.selectedProfileId) ||
    selectedRuntimeRejectsRecording(decisions, runtimeId, evaluation.selectedCredential)
  ) {
    return undefined;
  }
  return recordingDestinationRevision({
    agentId,
    provider,
    model,
    runtime: runtimeId,
    profileId: evaluation.selectedProfileId,
    api: evaluation.selectedRoute?.api ?? entry.api,
    baseUrl: evaluation.selectedRoute?.baseUrl ?? entry.baseUrl,
  });
}

export async function recordingMatchesAttempt(
  recording: NonNullable<ReturnType<typeof readUnsentRecording>>,
  attempt: Pick<EmbeddedRunAttemptParams, "provider" | "modelId" | "authProfileId" | "model">,
  agentId: string,
  runtime: string = OPENCLAW_AGENT_RUNTIME_ID,
) {
  const { provider, modelId, authProfileId, model } = attempt;
  const revision = recording.queuedRevision ? await recording.queuedRevision : recording.revision;
  return (
    revision ===
    recordingDestinationRevision({
      agentId,
      provider,
      model: modelId,
      runtime,
      profileId: authProfileId,
      api: model.api,
      baseUrl: model.baseUrl,
    })
  );
}

type AccountInput = {
  profileId?: string;
  outcomes?: ModelCatalogSnapshot["providerOutcomes"];
  privateOutcomes?: ModelCatalogSnapshot["providerOutcomes"];
};

function accountAudioInput(
  provider: string,
  id: string,
  route: RecordingRoute,
  account: AccountInput,
): boolean | undefined {
  if (!account.profileId || !route.api || !route.baseUrl) {
    return undefined;
  }
  const matches = (outcome: NonNullable<AccountInput["outcomes"]>[number]) =>
    outcome.provider === provider &&
    outcome.modelAudioInput &&
    modelTransportRoutesPhysicallyMatch(route, outcome.modelAudioInput);
  const selected = (account.privateOutcomes ?? account.outcomes)?.find(
    (outcome) => outcome.profileId === account.profileId && matches(outcome),
  );
  if (selected) {
    return selected.status === "ready" && selected.modelAudioInput?.byModel[id] === true;
  }
  return account.outcomes?.some(matches) ? false : undefined;
}

export function selectedAccountAudioInput(
  decisions: ReturnType<typeof createModelCatalogDecisions>,
  profileId: string | undefined,
  model: { provider: string; id: string },
  route: RecordingRoute,
): boolean | undefined {
  if (!profileId || !acceptsAudioBlocks(route.api)) {
    return undefined;
  }
  if (!decisions.isCurrent()) {
    return false;
  }
  const credential = decisions.authStore.profiles[profileId];
  return accountAudioInput(model.provider, model.id, route, {
    profileId,
    outcomes: decisions.snapshot.providerOutcomes,
    privateOutcomes: credential
      ? decisions.accountCatalog?.readPublishedOutcomes(profileId, credential)
      : undefined,
  });
}

export function supportsRecordingInput(
  model: RecordingRoute & {
    provider: string;
    id: string;
    input?: readonly string[];
    inference?: { audioInput?: boolean };
  },
  route: RecordingRoute = model,
  options?: {
    cfg?: OpenClawConfig;
    authoredInput?: boolean;
    lookup?: typeof configuredInput;
    accountAudio?: boolean;
    manifestRegistry?: { plugins: readonly PluginManifestRecord[] };
  },
): boolean {
  if (!route.api || !acceptsAudioBlocks(route.api)) {
    return false;
  }
  const selected = options?.accountAudio;
  if (selected === false || (selected === undefined && model.inference?.audioInput === false)) {
    return false;
  }
  if (selected === undefined && model.input?.includes("audio") === true) {
    return true;
  }
  const authoredRestriction =
    options?.authoredInput ??
    hasAuthoredInputWithoutAudio({
      cfg: options?.cfg,
      lookup: options?.lookup,
      provider: model.provider,
      modelId: model.id,
      route,
    });
  if (authoredRestriction) {
    return false;
  }
  if (selected === true) {
    return true;
  }
  const manifestRegistry = options?.manifestRegistry?.plugins.length
    ? options.manifestRegistry
    : undefined;
  return (
    resolveBundledProviderPolicySurface(
      model.provider,
      manifestRegistry ? { manifestRegistry } : undefined,
    )?.supportsNativeAudioInput?.({
      provider: model.provider,
      modelId: model.id,
      api: route.api,
      baseUrl: route.baseUrl,
    }) === true
  );
}

export function resolveAttemptProviderInput(
  model: Pick<ProviderRuntimeModel, "id" | "provider" | "api" | "baseUrl" | "input"> & {
    inference?: { audioInput?: boolean };
    [nativeModelCatalogEntry]?: ModelCatalogEntry;
    [endpointInput]?: {
      api?: string;
      baseUrl?: string;
      modalities?: readonly string[];
      authoredInput?: boolean;
    };
  },
  cfg?: OpenClawConfig,
  admitted?: ModelCatalogSnapshot,
  manifestRegistry?: { plugins: readonly PluginManifestRecord[] },
  profileId?: string,
  privateOutcomes?: ModelCatalogSnapshot["providerOutcomes"],
  runtimeId: string = OPENCLAW_AGENT_RUNTIME_ID,
): ProviderModel["input"] | undefined {
  const ref = { cfg, provider: model.provider, modelId: model.id, api: model.api };
  const extra: ProviderModel["input"] = [];
  const media = transportMedia(model.api);
  if (media?.audio !== undefined) {
    const native = model[nativeModelCatalogEntry];
    if (
      native?.nativeRuntime === runtimeId &&
      nativeRuntimeRejectsAudio(native, model, profileId)
    ) {
      return undefined;
    }
    const dynamicEndpoint = model[endpointInput];
    const endpoint = dynamicEndpoint ?? configuredInput(ref);
    const routeMatches = modelTransportRoutesPhysicallyMatch(model, endpoint);
    const authoredInput = dynamicEndpoint
      ? routeMatches && endpoint.modalities !== undefined
      : routeMatches && endpoint.authoredInput === true;
    let modalities: readonly string[] | undefined = authoredInput ? endpoint.modalities : undefined;
    let inference = model.inference;
    const useCatalogRoute = !dynamicEndpoint && Boolean(model.baseUrl);
    if (admitted && (useCatalogRoute || runtimeId !== OPENCLAW_AGENT_RUNTIME_ID)) {
      const entry = findSelectedCatalogEntry({
        catalog: admitted.entries,
        provider: model.provider,
        model: model.id,
      });
      const selected =
        entry &&
        selectModelCatalogRuntimeEntry({
          entry,
          routeVariants: admitted.routeVariants,
          runtimeId,
        });
      if (nativeRuntimeRejectsAudio(selected?.entry, model, profileId)) {
        return undefined;
      }
      const row =
        useCatalogRoute &&
        selected?.variants.find(
          (variant) =>
            variant.api && variant.baseUrl && modelTransportRoutesPhysicallyMatch(model, variant),
        );
      if (row) {
        if (!authoredInput) {
          modalities = row.input;
        }
        inference =
          inference?.audioInput === false || row.inference?.audioInput === false
            ? { ...row.inference, ...inference, audioInput: false }
            : (row.inference ?? inference);
      }
    }
    if (modalities === undefined && routeMatches) {
      modalities = endpoint.modalities;
    }
    if (
      supportsRecordingInput({ ...model, input: modalities, inference }, model, {
        authoredInput: authoredInput && !modalities?.includes("audio"),
        accountAudio: accountAudioInput(model.provider, model.id, model, {
          profileId,
          privateOutcomes,
          outcomes: admitted?.providerOutcomes,
        }),
        manifestRegistry,
      })
    ) {
      extra.push("audio");
    }
  }
  if (media?.video === "configured" && configuredModelSupportsNativeVideo(ref)) {
    extra.push("video");
  }
  return extra.length ? [...(model.input ?? ["text"]), ...extra] : undefined;
}
