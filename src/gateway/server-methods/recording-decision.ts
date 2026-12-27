import { acceptsAudioBlocks } from "@openclaw/ai/provider-types";
import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type {
  ModelsListParams,
  ModelsListResult,
} from "../../../packages/gateway-protocol/src/schema/model-catalog.js";
import { isDefaultAgentRuntimeId } from "../../agents/agent-runtime-id.js";
import { resolveEffectiveAgentDir } from "../../agents/agent-scope-config.js";
import { createNativeModelOwnedRuntimeModel, DEFAULT_PROVIDER } from "../../agents/defaults.js";
import { createModelCatalogDecisions } from "../../agents/model-catalog-decisions.js";
import { findModelInCatalog, findSelectedCatalogEntry } from "../../agents/model-catalog-lookup.js";
import type { ModelCatalogSnapshot } from "../../agents/model-catalog.types.js";
import { previewModelFallbackAttempt } from "../../agents/model-fallback-plan.js";
import { resolveFallbackAuthProfileId } from "../../agents/model-fallback-rate-limit.js";
import {
  nativeRuntimeRejectsAudio,
  selectedAccountAudioInput,
  selectedRuntimeRejectsRecording,
  hasAuthoredInputWithoutAudio,
  recordingDestinationRevision,
  resolveAttemptProviderInput as attemptInput,
  supportsRecordingInput,
  supportsRecordingRuntime,
} from "../../agents/model-input.js";
import {
  resolveDefaultModelForAgent,
  resolveEffectiveModelFallbacks,
  sessionModelFallbackSelection,
} from "../../agents/model-selection-config.js";
import {
  allowsStoredModelOverride,
  createModelVisibilityPolicy,
} from "../../agents/model-visibility-policy.js";
import * as policy from "../../agents/operator-model-policy.js";
import type { PreparedOperatorModelPolicy } from "../../agents/operator-model-policy.types.js";
import { ToolAuthorizationError } from "../../agents/tool-input-error.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ChatMetadataReadParams } from "./chat-metadata-contract.js";
import { resolveSessionCatalogRuntime } from "./chat-metadata-session-projection.js";
import { preparedRecordingCatalog } from "./models-list-context.js";

type Recording = NonNullable<ModelsListResult["recording"]>;
type Choice = ModelsListResult["models"][number];
type Decision = { recording: Recording; currentModel?: Choice; pending?: boolean };

export function recordingDecision(input: {
  present: (row: Choice) => Choice | undefined;
  native?: "blocked" | { auth: "host" | "native"; modelRef?: ChatMetadataReadParams["turnModel"] };
  cfg: OpenClawConfig;
  agentId: string;
  scope?: ChatMetadataReadParams;
  draft?: ModelsListParams["recordingTarget"];
  operatorModelPolicy?: PreparedOperatorModelPolicy;
  discovered?: ModelCatalogSnapshot;
  result: ModelsListResult;
  catalog: ModelsListResult;
}): Decision {
  const { cfg, agentId, scope, draft, operatorModelPolicy, result, catalog } = input;
  const session = scope?.sessionEntry;
  const unavailable: Decision = { recording: { supported: false, revision: "unavailable" } };
  const facts = preparedRecordingCatalog.get(result.models);
  const normalization = {
    cfg,
    agentId,
    manifestPlugins: facts?.projector.metadataSnapshot ?? [],
    allowPluginNormalization: false,
    allowManifestNormalization: true,
  };
  const primary = resolveDefaultModelForAgent(normalization);
  const turn = scope?.turnModel;
  const initial =
    draft ??
    (input.native === "blocked" ? undefined : input.native?.modelRef) ??
    (turn?.probeFallback && operatorModelPolicy && !operatorModelPolicy.allows(turn)
      ? turn.probeFallback
      : turn) ??
    primary;
  if (!initial && !operatorModelPolicy) {
    return unavailable;
  }
  const visibility = createModelVisibilityPolicy({
    ...normalization,
    defaultProvider: primary?.provider ?? initial?.provider ?? DEFAULT_PROVIDER,
    defaultModel: primary,
    catalog: facts?.projector.snapshot.entries ?? result.models,
  });
  const { operatorModelPolicy: role, native } = input;
  const waiting = role && result.pendingProviders;
  if (role && waiting?.length) {
    const wildcards = policy.captureOperatorModelPolicySnapshot(role)?.allowed.wildcards ?? [];
    const keys = [...(visibility.allowAny ? [] : visibility.allowedKeys), ...wildcards];
    const refs = [...role.models, ...keys.map(parseProviderModelRef)];
    unavailable.pending = refs.some(
      (ref) => ref && waiting.includes(ref.provider) && visibility.allows(ref) && role.allows(ref),
    );
  }
  if (!initial || turn?.unsupportedChat || native === "blocked") {
    return unavailable;
  }
  const locked = session?.modelSelectionLocked;
  let requested = { provider: initial.provider, model: initial.model };
  if (!locked && !allowsStoredModelOverride(visibility, requested, session)) {
    if (draft) {
      return unavailable;
    }
    const target = turn?.channelSelection ?? primary;
    if (!target) {
      return unavailable;
    }
    try {
      const selected = visibility.resolveSelection({ ...target, routeResolution: "resolved" });
      if (!selected) {
        return unavailable;
      }
      requested = selected;
    } catch (error) {
      if (error instanceof ToolAuthorizationError) {
        return unavailable;
      }
      throw error;
    }
  }
  if (operatorModelPolicy && !operatorModelPolicy.allows(requested)) {
    if (locked || draft) {
      return unavailable;
    }
    const permitted = policy.resolveOperatorModelDefault({
      ...normalization,
      model: requested,
      policy: operatorModelPolicy,
      allows: visibility.allows,
    });
    if (!permitted) {
      return unavailable;
    }
    requested = permitted;
  }
  const worker = cfg.cloudWorkers?.requiredProfile || scope?.workerInference === "worker";
  if (native?.auth === "native") {
    const runtime = resolveSessionCatalogRuntime(session);
    const row = findSelectedCatalogEntry({ catalog: catalog.models, ...initial });
    if (!runtime || (!row && !facts?.projector.isCurrent())) {
      return unavailable;
    }
    const { provider, model: id } = initial;
    const agentRuntime = { id: runtime, source: "model" as const };
    const ref = { provider, id, name: row?.name ?? id, agentRuntime };
    const choice = facts?.project(ref, runtime, true) ?? (row && ref);
    const currentModel = choice && input.present(choice);
    const audio = currentModel?.available !== false && currentModel?.input?.includes("audio");
    const same = turn?.replacedOverride || (turn?.provider === provider && turn.model === id);
    if (!row || !same || !facts || !audio || worker || !supportsRecordingRuntime(runtime)) {
      return { ...unavailable, currentModel };
    }
    const { snapshot, metadataSnapshot } = facts.projector;
    const registry = metadataSnapshot.manifestRegistry;
    const target = createNativeModelOwnedRuntimeModel({ provider, modelId: id });
    const media = attemptInput(target, cfg, snapshot, registry, undefined, undefined, runtime);
    if (media?.includes("audio")) {
      const revision = recordingDestinationRevision({ ...target, agentId, model: id, runtime });
      return { ...unavailable, currentModel, recording: { supported: true, revision } };
    }
    return { ...unavailable, currentModel };
  }
  const pin = facts?.projector.userPinForProvider(requested.provider);
  const configured = scope?.turnModel;
  const runtimeFor = (provider: string, model: string) =>
    draft?.agentRuntime ??
    resolveSessionCatalogRuntime(
      session,
      configured?.replacedOverride ||
        configured?.model !== model ||
        configured?.provider !== provider
        ? { cfg, provider }
        : undefined,
    );
  const select = (ref: typeof requested, owner = facts?.projector) => {
    const direct = findSelectedCatalogEntry({ catalog: catalog.models, ...ref });
    const cli = !direct && owner?.cliRuntimeBindings.find((b) => b.runtime === ref.provider);
    const row = cli ? findModelInCatalog(catalog.models, cli.provider, ref.model) : direct;
    const preferred = cli ? cli.runtime : runtimeFor(ref.provider, ref.model);
    const runtime = preferred && !isDefaultAgentRuntimeId(preferred) ? preferred : "auto";
    const named = owner !== facts?.projector;
    if (!row || (!named && (runtime === "auto" || row.agentRuntime?.id === runtime))) {
      return row;
    }
    const match = !named && row.runtimeChoices?.find((item) => item.agentRuntime.id === runtime);
    if (match) {
      const { id, provider, name, alias, tags, providerName, providerIcon } = row;
      return { id, provider, name, alias, tags, providerName, providerIcon, ...match };
    }
    const choice = (named || (session && !cli)) && facts?.project(row, runtime, false, owner);
    return choice ? input.present(choice) : undefined;
  };
  if (worker) {
    return { ...unavailable, currentModel: select(requested) };
  }
  const attempt = previewModelFallbackAttempt({
    cfg,
    agentId,
    agentDir: facts?.params.agentDir ?? resolveEffectiveAgentDir(cfg, agentId),
    onEligibilityChangeAt: facts?.projector.accountCatalog?.invalidateAt,
    sessionKey: scope?.sessionKey,
    sessionId: session?.sessionId,
    provider: requested.provider,
    model: requested.model,
    requestedRouteResolution: "resolved",
    authStore: facts?.projector.authStore ?? null,
    manifestPlugins: facts?.projector.metadataSnapshot ?? [],
    userLockedAuthProfileId: pin,
    operatorModelPolicy,
    resolveAgentHarnessRuntimeOverride: runtimeFor,
    fallbacksOverride: resolveEffectiveModelFallbacks({
      cfg,
      agentId,
      sessionKey: scope?.sessionKey,
      selectedModel: requested,
      modelSelectionLocked: locked,
      selectionContext: "chat",
      ...(draft
        ? { hasSessionModelOverride: true, modelOverrideSource: "user" as const }
        : sessionModelFallbackSelection(session, requested)),
    }),
  });
  if (!attempt) {
    unavailable.currentModel = select(requested);
    return unavailable;
  }
  const { provider, model } = attempt;
  const profile = resolveFallbackAuthProfileId({
    cfg,
    authStore: facts?.projector.authStore ?? null,
    userLockedAuthProfileId: pin,
    candidate: attempt,
  });
  const named = profile !== undefined && profile !== pin;
  const chosen =
    facts && named
      ? createModelCatalogDecisions({
          ...facts.params,
          profileProvider: provider,
          preferredProfileId: profile,
          pinnedProfileId: profile,
        })
      : facts?.projector;
  const choice = named && !chosen ? undefined : select(attempt, chosen);
  unavailable.currentModel = choice;
  const runtimeId = choice?.agentRuntime?.id ?? "openclaw";
  if (!choice || !supportsRecordingRuntime(runtimeId)) {
    return unavailable;
  }
  const logical = findSelectedCatalogEntry({ catalog: chosen?.snapshot.entries, provider, model });
  const { entry, evaluation, sourceEntry } =
    (logical && chosen?.prepareRuntimeVariant(logical, runtimeId)()) ?? {};
  const requiredProfile = named ? profile : entry && chosen?.pinnedProfileForEntry(entry);
  const profileId = evaluation?.selectedProfileId ?? profile;
  const pickerAccountUnavailable =
    choice.unavailableReason === "auth-failed" ||
    choice.unavailableReason === "missing-auth" ||
    choice.unavailableReason === "cooldown";
  if (
    (chosen &&
      selectedRuntimeRejectsRecording(chosen, runtimeId, evaluation?.selectedCredential)) ||
    (entry &&
      nativeRuntimeRejectsAudio(
        sourceEntry,
        evaluation?.selectedRoute ?? entry,
        profileId,
        chosen,
      )) ||
    (choice.available === false &&
      !(named && pickerAccountUnavailable && evaluation?.availability === true) &&
      !(attempt.cooldownProbe && choice.unavailableReason === "cooldown")) ||
    (evaluation?.availability === false &&
      !(attempt.cooldownProbe && evaluation.unavailableReason === "cooldown")) ||
    (requiredProfile !== undefined && evaluation?.selectedProfileId !== requiredProfile)
  ) {
    return unavailable;
  }
  const accountAudio =
    entry && chosen
      ? selectedAccountAudioInput(chosen, profileId, entry, evaluation?.selectedRoute ?? entry)
      : undefined;
  const supported = entry
    ? supportsRecordingInput(entry, evaluation?.selectedRoute, {
        cfg,
        accountAudio,
        manifestRegistry: facts?.projector.metadataSnapshot?.manifestRegistry,
      })
    : choice.input?.includes("audio") === true;
  if (!supported) {
    const discovered = input.discovered;
    const refreshed = findSelectedCatalogEntry({ catalog: discovered?.entries, provider, model });
    if (
      accountAudio === false ||
      entry?.inference?.audioInput === false ||
      (entry &&
        hasAuthoredInputWithoutAudio({
          cfg,
          provider: entry.provider,
          modelId: entry.id,
          route: evaluation?.selectedRoute ?? entry,
        })) ||
      !refreshed ||
      refreshed.inference?.audioInput === false ||
      !acceptsAudioBlocks(refreshed.api) ||
      !discovered?.acceptedDiscoveryOrigins?.some((origin) => origin.provider === provider)
    ) {
      return unavailable;
    }
  }
  const revision = recordingDestinationRevision({
    agentId,
    provider,
    model,
    runtime: runtimeId,
    profileId,
    auth: chosen,
    api: evaluation?.selectedRoute?.api ?? entry?.api,
    baseUrl: evaluation?.selectedRoute?.baseUrl ?? entry?.baseUrl,
  });
  return { ...unavailable, recording: { supported: true, revision } };
}
