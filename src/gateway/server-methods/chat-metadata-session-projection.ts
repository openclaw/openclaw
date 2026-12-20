import type { ModelChoice } from "../../../packages/gateway-protocol/src/schema/agents-models-skills.js";
import { readAcpSessionMetaForEntries } from "../../acp/runtime/session-meta-readonly.js";
import type { PreparedAgentCredentialModes } from "../../agents/agent-auth-credential-modes.js";
import {
  isDefaultAgentRuntimeId,
  normalizeOptionalAgentRuntimeId,
} from "../../agents/agent-runtime-id.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { AgentHarnessSessionRuntimeOwnership } from "../../agents/harness/types.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "../../agents/model-catalog.types.js";
import {
  allowsStoredModelOverride,
  createModelVisibilityPolicy,
  needsSelectionCatalog,
} from "../../agents/model-visibility-policy.js";
import { createModelCatalogIdentityKeyResolver } from "../../agents/openai-model-routes.js";
import { getPreparedModelRuntimeAuthMaterializations } from "../../agents/prepared-model-runtime-auth.js";
import type { PreparedModelRuntimeSnapshot } from "../../agents/prepared-model-runtime.js";
import {
  resolveSessionModelRef,
  resolveSessionConfiguredDefault,
} from "../../agents/session-model-ref.js";
import { resolveSessionRuntimeOverrideForProvider } from "../../agents/session-runtime-compat.js";
import { resolveStoredSelection } from "../../agents/stored-model-decision.js";
import { captureRuntimeConfig } from "../../config/runtime-source-projection.js";
import { resolveCollapsedSessionAuthPinSource } from "../../config/sessions/auth-profile-override-provenance.js";
import { resolveSessionModelOverrideSource } from "../../config/sessions/model-override-provenance.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { resolveSessionPinnedHarnessId } from "../../sessions/agent-harness-session-key.js";
import {
  settleCurrentReadPreparations,
  withCurrentReadAuthority,
  type CurrentReadAuthority,
} from "../../shared/current-read-authority.js";
import { resolveGatewaySessionRuntimeSelectionLocked } from "../session-utils-projection.js";
import { workerInferenceMetadata } from "../worker-environments/inference-placement.js";
import {
  type prepareChatAccountSelection,
  resolveChatAccountSelection,
} from "./chat-account-selection.js";
import type {
  ChatMetadataReadParams,
  ChatMetadataResult,
  ChatMetadataSessionEntry,
} from "./chat-metadata-contract.js";
import type { GatewayModelCatalogContext } from "./models-list-context.js";
import { hasModelChoiceAccountPin } from "./models-list-public-projection.js";

export type ChatMetadataProjectionFacts = {
  agentId: string;
  owner: PreparedModelRuntimeSnapshot;
  authStore: AuthProfileStore;
  authModes: PreparedAgentCredentialModes;
  modelCatalog: ModelCatalogSnapshot;
};

export type PreparedChatMetadataProjection = Awaited<
  ReturnType<typeof prepareChatMetadataModelProjection>
> & {
  agent: ChatMetadataProjectionFacts &
    Pick<ChatMetadataResult, "commands" | "swarmEnabled"> & { revision: string };
};

export function readPreparedChatMetadata(
  projection: Pick<PreparedChatMetadataProjection, "read" | "agent">,
  readParams: ChatMetadataReadParams,
  config: OpenClawConfig,
  acpMeta: SessionAcpMeta | null,
  runtimeOwnership: AgentHarnessSessionRuntimeOwnership | undefined,
  readAccountSelection?: Awaited<ReturnType<typeof prepareChatAccountSelection>>,
): ChatMetadataResult {
  readParams.draftAccountSelection?.assertCurrent();
  const { agent } = projection;
  const metadata: ChatMetadataResult = {
    ...projection.read(),
    ...(readParams.turnModel?.unsupportedChat
      ? { modelSelectionPolicy: { restricted: true as const, defaultModel: null } }
      : {}),
    ...(agent.commands !== undefined ? { commands: agent.commands } : {}),
    swarmEnabled: agent.swarmEnabled,
    accountSelection:
      readAccountSelection?.() ??
      resolveChatAccountSelection({
        authStore: agent.authStore,
        sessionEntry: readParams.sessionEntry,
      }),
  };
  const projected = metadata.models
    ? {
        ...metadata,
        models: projectSessionModelCatalog(
          readParams,
          metadata.modelSelectionPolicy?.restricted
            ? retainSessionModelChoice(metadata.models, readParams)
            : metadata.models,
          config,
          runtimeOwnership,
        ),
      }
    : metadata;
  if (!readParams.sessionKey) {
    return projected;
  }
  return {
    ...projected,
    runtimeSelectionLocked: resolveGatewaySessionRuntimeSelectionLocked(
      readParams.sessionEntry,
      acpMeta ?? undefined,
    ),
    requiredWorkerInferenceProfileId: resolveRequiredWorkerInferenceProfileId(readParams, config),
  };
}

export async function prepareSessionAcpMeta(
  params: Pick<ChatMetadataReadParams, "agentId" | "sessionKey" | "sessionEntry">,
  cfg: OpenClawConfig,
): Promise<SessionAcpMeta | null> {
  if (!params.sessionKey) {
    return null;
  }
  const [meta] = await readAcpSessionMetaForEntries({
    cfg,
    entries: [
      { agentId: params.agentId, sessionKey: params.sessionKey, entry: params.sessionEntry },
    ],
  });
  return meta ?? null;
}

export async function prepareChatMetadataModelProjection(params: {
  context: GatewayModelCatalogContext;
  facts: ChatMetadataProjectionFacts;
  channelModel?: ChatMetadataReadParams["turnModel"];
  requesterProfileId?: string;
  preferredProfileId?: string;
  pinnedProfileId?: string;
  profileProvider?: string;
  runtimeOverride?: string;
  assertCurrent?: () => void;
  withCurrent?: CurrentReadAuthority["withCurrent"];
}): Promise<{
  modelCatalog: ModelCatalogEntry[];
  read: () => Pick<ChatMetadataResult, "models" | "modelSelectionPolicy">;
  isCurrent: () => boolean;
}> {
  const [{ prepareModelsListResult }, { prepareModelCatalogDecisions }] = await Promise.all([
    import("./models-list-result.js"),
    import("../../agents/model-catalog-decisions.js"),
  ]);
  await withCurrentReadAuthority(params, () => {});
  const snapshot = params.facts.modelCatalog;
  const config = captureRuntimeConfig(params.facts.owner.config);
  const projectorParams: Parameters<typeof prepareModelCatalogDecisions>[0] = {
    cfg: config,
    agentId: params.facts.agentId,
    snapshot,
    metadataSnapshot: params.facts.owner.metadataSnapshot,
    preparedAuthStore: params.facts.authStore,
    accountCatalog: params.facts.owner.accountCatalog,
    requesterProfileId: params.requesterProfileId,
    preparedRuntimeAuthModes: params.facts.authModes,
    preparedRuntimeAuthMaterializations: getPreparedModelRuntimeAuthMaterializations(
      params.facts.owner,
    ),
    pluginRegistry: params.facts.owner.pluginRegistry,
    isCurrent: params.facts.owner.isCurrent,
    observationConfig: params.facts.owner.observationConfig,
    ...(params.preferredProfileId ? { preferredProfileId: params.preferredProfileId } : {}),
    ...(params.pinnedProfileId ? { pinnedProfileId: params.pinnedProfileId } : {}),
    ...(params.profileProvider ? { profileProvider: params.profileProvider } : {}),
    ...(params.runtimeOverride ? { runtimeOverride: params.runtimeOverride } : {}),
  };
  const projector = await prepareModelCatalogDecisions(projectorParams, params);
  const work = [
    projector.projectCatalog(params),
    prepareModelsListResult({
      source: { kind: "gateway", context: params.context },
      agentId: params.facts.agentId,
      params: { view: "configured", includeDefaultModels: false },
      ...(params.channelModel
        ? { readScope: { agentId: params.facts.agentId, turnModel: params.channelModel } }
        : {}),
      preloadedCatalog: {
        agentId: params.facts.agentId,
        config,
        snapshot,
      },
      preloadedOnly: true,
      preparationAuthority: params,
      catalogProjector: projector,
    }),
  ] as const;
  const [modelCatalog, readModels] = await settleCurrentReadPreparations(work);
  await withCurrentReadAuthority(params, () => {});
  return {
    modelCatalog,
    read: () => {
      const { models, modelSelectionPolicy } = readModels.read();
      return { models, ...(modelSelectionPolicy ? { modelSelectionPolicy } : {}) };
    },
    isCurrent: readModels.isCurrent,
  };
}

export function resolveSessionCatalogRuntime(
  entry: ChatMetadataSessionEntry | undefined,
  replacement?: { cfg: OpenClawConfig; provider: string },
) {
  if (replacement) {
    return resolveSessionRuntimeOverrideForProvider({
      cfg: replacement.cfg,
      provider: replacement.provider,
      entry,
    });
  }
  const pinned = resolveSessionPinnedHarnessId(entry);
  return isDefaultAgentRuntimeId(pinned)
    ? normalizeOptionalAgentRuntimeId(entry?.agentRuntimeOverride)
    : pinned;
}

export function allowsSessionTurnModel(
  visibility: Parameters<typeof allowsStoredModelOverride>[0],
  model: Parameters<typeof allowsStoredModelOverride>[1],
  session?: Pick<ChatMetadataReadParams, "sessionEntry" | "turnModel">,
) {
  const turn = session?.turnModel;
  return (
    (turn?.stickyRequested !== undefined &&
      turn.provider === model.provider &&
      turn.model === model.model) ||
    allowsStoredModelOverride(visibility, model, session?.sessionEntry)
  );
}

export function previewSessionCatalogEntry(
  entry: ChatMetadataSessionEntry | undefined,
  cfg: OpenClawConfig,
  agentId: string,
  catalog: ModelCatalogSnapshot,
  scope?: Pick<ChatMetadataReadParams, "sessionKey" | "turnModel">,
) {
  const turn = scope?.turnModel;
  if (turn?.stickyRequested) {
    const pinned =
      entry?.authProfileOverride &&
      resolveCollapsedSessionAuthPinSource(entry) === "user" &&
      (entry.providerOverride ?? turn.stickyRequested.provider) === turn.provider;
    return {
      ...entry,
      providerOverride: turn.provider,
      modelOverride: turn.model,
      modelOverrideSource: "auto" as const,
      authProfileOverride: pinned ? entry.authProfileOverride : turn.configuredFallbackProfileId,
      authProfileOverrideSource:
        pinned || turn.configuredFallbackProfileId ? ("user" as const) : undefined,
    };
  }
  if (
    !entry?.authProfileOverride ||
    !entry.modelOverride ||
    entry.modelSelectionLocked ||
    entry.modelOverrideSource === "default"
  ) {
    return entry;
  }
  const stored = resolveSessionModelRef(cfg, entry, agentId, { allowPluginNormalization: false });
  if (!stored) {
    return entry;
  }
  const primary = resolveSessionConfiguredDefault(cfg, agentId, {
    allowPluginNormalization: false,
  });
  const visibility = createModelVisibilityPolicy({
    cfg,
    agentId,
    catalog: [],
    defaultProvider: primary?.provider ?? stored.provider,
    defaultModel: primary,
    allowManifestNormalization: true,
    allowPluginNormalization: false,
  });
  const incoming = scope?.turnModel?.channelSelection ?? primary;
  const decision = resolveStoredSelection({
    cfg,
    sessionKey: scope?.sessionKey,
    agentId,
    entry,
    model: stored,
    primary: incoming,
    incoming,
    catalog: catalog.entries,
    visibility,
    authoritative: catalog.authoritative !== false || !needsSelectionCatalog(visibility, primary),
    normalization: { allowPluginNormalization: false, allowManifestNormalization: true },
  });
  if (!decision.clearAccount) {
    return entry;
  }
  const preview = { ...entry };
  delete preview.authProfileOverride;
  delete preview.authProfileOverrideSource;
  delete preview.authProfileOverrideCompactionCount;
  return preview;
}

export function resolveSessionCatalogProfiles(
  sessionEntry: ChatMetadataSessionEntry | undefined,
  config: OpenClawConfig,
  agentId: string,
): {
  preferredProfileId?: string;
  pinnedProfileId?: string;
  profileProvider?: string;
  runtimeOverride?: string;
} {
  const profileId = sessionEntry?.authProfileOverride?.trim();
  const requestedRuntime = sessionEntry?.agentRuntimeOverride?.trim();
  const provider =
    (sessionEntry?.modelOverrideSource === "default"
      ? undefined
      : sessionEntry?.providerOverride) ??
    (requestedRuntime
      ? resolveSessionModelRef(config, sessionEntry, agentId, {
          allowPluginNormalization: false,
        })?.provider
      : undefined);
  const runtime =
    requestedRuntime && provider
      ? resolveSessionCatalogRuntime(sessionEntry, { cfg: config, provider })
      : undefined;
  const context = {
    ...(provider ? { profileProvider: provider } : {}),
    ...(runtime ? { runtimeOverride: runtime } : {}),
  };
  if (!profileId) {
    return context;
  }
  const profileSource = resolveCollapsedSessionAuthPinSource(sessionEntry);
  return {
    preferredProfileId: profileId,
    ...context,
    ...(profileSource === "user" ? { pinnedProfileId: profileId } : {}),
  };
}

export function sessionProjectionKey(
  agentId: string,
  profiles: ReturnType<typeof resolveSessionCatalogProfiles>,
): string {
  return [
    normalizeAgentId(agentId),
    profiles.preferredProfileId ?? "",
    profiles.pinnedProfileId ?? "",
    profiles.profileProvider ?? "",
    profiles.runtimeOverride ?? "",
  ].join("\0");
}

export function hasSessionCatalogContext(
  profiles: ReturnType<typeof resolveSessionCatalogProfiles>,
) {
  return (
    profiles.preferredProfileId !== undefined ||
    profiles.pinnedProfileId !== undefined ||
    profiles.profileProvider !== undefined ||
    profiles.runtimeOverride !== undefined
  );
}

export function resolveRequiredWorkerInferenceProfileId(
  readParams: ChatMetadataReadParams,
  config: OpenClawConfig,
): string | undefined {
  const required = config.cloudWorkers?.requiredProfile;
  const profile = required ? config.cloudWorkers?.profiles?.[required] : undefined;
  const runtime = resolveSessionCatalogRuntime(readParams.sessionEntry);
  return (isDefaultAgentRuntimeId(runtime) || runtime === "openclaw") &&
    profile &&
    workerInferenceMetadata({ providerId: profile.provider, profileSnapshot: profile }).inference
    ? required
    : undefined;
}

export function retainSessionModelChoice(
  rows: ModelChoice[],
  session: Pick<ChatMetadataReadParams, "sessionEntry" | "turnModel"> | undefined,
): ModelChoice[] {
  const turn = session?.turnModel;
  if (
    !turn ||
    turn.unsupportedChat ||
    (!turn.inherited &&
      (turn.replacedOverride || !resolveSessionModelOverrideSource(session.sessionEntry))) ||
    rows.some((row) => row.provider === turn.provider && row.id === turn.model)
  ) {
    return rows;
  }
  return [...rows, { provider: turn.provider, id: turn.model, name: turn.model, available: false }];
}

export function projectSessionModelCatalog(
  readParams: ChatMetadataReadParams,
  models: ModelChoice[],
  config: OpenClawConfig,
  ownership: AgentHarnessSessionRuntimeOwnership | undefined,
  availability: "hidden" | "admitted" = "hidden",
): ModelChoice[] {
  const requiredWorker = resolveRequiredWorkerInferenceProfileId(readParams, config);
  const nativeAuth = ownership?.auth === "native";
  const entry = readParams.sessionEntry;
  const authProfileSource = resolveCollapsedSessionAuthPinSource(entry);
  const workerAuth =
    (readParams.workerInference === "worker" || requiredWorker !== undefined) &&
    !readParams.draftAccountSelection &&
    (!entry?.agentRuntimeOverride?.trim() ||
      normalizeOptionalAgentRuntimeId(entry.agentRuntimeOverride) === "openclaw") &&
    !(entry?.authProfileOverride?.trim() && authProfileSource === "user");
  if (!nativeAuth && !workerAuth) {
    return models;
  }
  const identityKey = createModelCatalogIdentityKeyResolver();
  const configuredWorkerModels = new Set(
    workerAuth && requiredWorker !== undefined
      ? Object.entries(config.models?.providers ?? {}).flatMap(([provider, definition]) =>
          definition.models.map((model) => identityKey({ provider, id: model.id })),
        )
      : [],
  );
  const ambientWorkerModel =
    workerAuth &&
    (entry?.modelOverrideSource === "default" || !entry?.modelOverride?.trim()) &&
    !entry?.agentRuntimeOverride?.trim() &&
    (readParams.sessionKey !== undefined || readParams.workerInference === "worker");
  const renderedModel =
    ownership?.modelRef ??
    resolveSessionModelRef(config, readParams.sessionEntry, readParams.agentId, {
      allowPluginNormalization: false,
    });
  return models.map((model) => {
    if (workerAuth && hasModelChoiceAccountPin(model)) {
      return model;
    }
    const configuredWorkerModel =
      workerAuth &&
      (!model.agentRuntime || model.agentRuntime.id === "openclaw") &&
      configuredWorkerModels.has(identityKey(model));
    const renderedSelection =
      model.provider === renderedModel?.provider && model.id === renderedModel.model;
    if (!configuredWorkerModel && ((!nativeAuth && !ambientWorkerModel) || !renderedSelection)) {
      return model;
    }
    if (
      workerAuth &&
      model.unavailableReason !== "missing-auth" &&
      model.unavailableReason !== "auth-failed"
    ) {
      return model;
    }
    const {
      available: _available,
      unavailableReason: _reason,
      unavailableUntil: _until,
      ...available
    } = model;
    return availability === "admitted" && renderedSelection
      ? { ...available, available: true }
      : available;
  });
}
