import { createHash } from "node:crypto";
import { acceptsAudioBlocks } from "@openclaw/ai/provider-types";
import type {
  ModelsListParams,
  ModelsListResult,
} from "../../../packages/gateway-protocol/src/schema/model-catalog.js";
import { isDefaultAgentRuntimeId } from "../../agents/agent-runtime-id.js";
import { resolveEffectiveAgentDir } from "../../agents/agent-scope-config.js";
import { createModelCatalogDecisions } from "../../agents/model-catalog-decisions.js";
import { findModelInCatalog } from "../../agents/model-catalog-lookup.js";
import type { ModelCatalogSnapshot } from "../../agents/model-catalog.types.js";
import { previewModelFallbackAttempt } from "../../agents/model-fallback-plan.js";
import { resolveFallbackAuthProfileId } from "../../agents/model-fallback-rate-limit.js";
import { supportsRecordingInput } from "../../agents/model-input.js";
import {
  resolveDefaultModelForAgent,
  resolveModelFallbackAvailability,
  modelFallbackOverrideFromAvailability,
} from "../../agents/model-selection-config.js";
import { resolveDirectChatFallbacks } from "../../agents/model-selection-resolve.js";
import {
  allowsStoredModelOverride,
  createModelVisibilityPolicy,
} from "../../agents/model-visibility-policy.js";
import { resolveOperatorModelDefault } from "../../agents/operator-model-policy.js";
import type { PreparedOperatorModelPolicy } from "../../agents/operator-model-policy.types.js";
import { ToolAuthorizationError } from "../../agents/tool-input-error.js";
import {
  resolveSessionModelOverrideSource,
  hasLegacyAutoFallbackWithoutOrigin,
} from "../../config/sessions/model-override-provenance.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ChatMetadataReadParams } from "./chat-metadata-contract.js";
import { resolveSessionCatalogRuntime } from "./chat-metadata-session-projection.js";
import { preparedRecordingCatalog } from "./models-list-context.js";

type Recording = NonNullable<ModelsListResult["recording"]>;
const unavailable: Recording = { supported: false, revision: "unavailable" };

export function recordingDecision(input: {
  cfg: OpenClawConfig;
  agentId: string;
  scope?: ChatMetadataReadParams;
  draft?: ModelsListParams["recordingTarget"];
  operatorModelPolicy?: PreparedOperatorModelPolicy;
  discovered?: ModelCatalogSnapshot;
  result: ModelsListResult;
  catalog: ModelsListResult;
}): Recording {
  const { cfg, agentId, scope, draft, operatorModelPolicy, result, catalog } = input;
  const session = scope?.sessionEntry;
  if (
    cfg.cloudWorkers?.requiredProfile ||
    scope?.workerInference === "worker" ||
    scope?.turnModel?.unsupportedChat
  ) {
    return unavailable;
  }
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
    (turn?.probeFallback && operatorModelPolicy && !operatorModelPolicy.allows(turn)
      ? turn.probeFallback
      : turn) ??
    primary;
  if (!initial) {
    return unavailable;
  }
  const visibility = createModelVisibilityPolicy({
    ...normalization,
    defaultProvider: primary?.provider ?? initial.provider,
    defaultModel: primary,
    catalog: facts?.projector.snapshot.entries ?? result.models,
  });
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
    const permitted = resolveOperatorModelDefault({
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
  const modelOverrideSource = draft
    ? "user"
    : hasLegacyAutoFallbackWithoutOrigin(session)
      ? undefined
      : (resolveSessionModelOverrideSource(session) ?? undefined);
  const fallbackScope = { cfg, agentId, modelOverrideSource } as const;
  const availability = resolveModelFallbackAvailability({
    ...fallbackScope,
    sessionKey: scope?.sessionKey,
    hasSessionModelOverride: Boolean(modelOverrideSource),
    selectedModel: requested,
    modelSelectionLocked: locked,
    subagentSpawnLineage: (session?.spawnDepth ?? 0) > 0,
  });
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
    fallbacksOverride: modelFallbackOverrideFromAvailability(
      resolveDirectChatFallbacks(availability, fallbackScope),
    ),
  });
  if (!attempt) {
    return unavailable;
  }
  const { provider, model } = attempt;
  const row = findModelInCatalog(catalog.models, provider, model);
  const runtime = runtimeFor(provider, model);
  const choice =
    isDefaultAgentRuntimeId(runtime) || row?.agentRuntime?.id === runtime
      ? row
      : row?.runtimeChoices?.find((item) => item.agentRuntime.id === runtime);
  if (!choice || (choice.agentRuntime && choice.agentRuntime.id !== "openclaw")) {
    return unavailable;
  }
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
  const logical = chosen && findModelInCatalog(chosen.snapshot.entries, provider, model);
  const { entry, evaluation } =
    (logical && chosen?.prepareRuntimeVariant(logical, "openclaw")()) ?? {};
  const requiredProfile = named ? profile : entry && chosen?.pinnedProfileForEntry(entry);
  const pickerAccountUnavailable =
    choice.unavailableReason === "auth-failed" ||
    choice.unavailableReason === "missing-auth" ||
    choice.unavailableReason === "cooldown";
  if (
    (choice.available === false &&
      !(named && pickerAccountUnavailable && evaluation?.availability === true) &&
      !(attempt.cooldownProbe && choice.unavailableReason === "cooldown")) ||
    (evaluation?.availability === false &&
      !(attempt.cooldownProbe && evaluation.unavailableReason === "cooldown")) ||
    (requiredProfile !== undefined && evaluation?.selectedProfileId !== requiredProfile)
  ) {
    return unavailable;
  }
  const supported = entry
    ? supportsRecordingInput(entry, evaluation?.selectedRoute)
    : choice.input?.includes("audio") === true;
  if (!supported) {
    const discovered = input.discovered;
    const refreshed = discovered && findModelInCatalog(discovered.entries, provider, model);
    if (
      !refreshed ||
      !acceptsAudioBlocks(refreshed.api) ||
      !discovered?.acceptedDiscoveryOrigins?.some((origin) => origin.provider === provider)
    ) {
      return unavailable;
    }
  }
  const revision = createHash("sha256")
    .update(
      JSON.stringify([
        agentId,
        provider,
        model,
        choice.agentRuntime?.id ?? "openclaw",
        evaluation?.selectedProfileId ?? profile,
        evaluation?.selectedRoute?.api ?? entry?.api,
        evaluation?.selectedRoute?.baseUrl ?? entry?.baseUrl,
      ]),
    )
    .digest("base64url");
  return { supported: true, revision };
}
