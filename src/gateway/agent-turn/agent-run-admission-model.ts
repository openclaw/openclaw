import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { resolveRunnableConfiguredAcpTarget } from "../../acp/configured-agent-target.js";
import { captureAcpSessionEntryBinding } from "../../acp/runtime/session-meta-entry.kernel.js";
import { readAcpSessionMetaForEntries } from "../../acp/runtime/session-meta-readonly.js";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import {
  NO_MODEL_CONFIGURED_MESSAGE,
  resolvePersistedOverrideModelRef,
} from "../../agents/model-selection.js";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import { resolveSessionConfiguredDefault } from "../../agents/session-model-ref.js";
import { resolvePersistedSessionRuntimeId } from "../../agents/session-runtime-compat.js";
import { subagentRuns } from "../../agents/subagents/registry/subagent-registry-memory.js";
import {
  resolveAcpSenderSpawnError,
  resolveAcpSpawnRuntimePolicyError,
} from "../../agents/subagents/spawn/acp-spawn-policy.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { resolveGatewaySessionTurnModelRef } from "../session-utils-store-lineage.js";
import type { PrepareAgentRunDispatchParams } from "./agent-run-admission-types.js";

async function hasStoredAcpPlacement(
  params: Pick<
    PrepareAgentRunDispatchParams,
    "cfg" | "cfgForAgent" | "sessionEntry" | "resolvedSessionKey" | "activeSessionAgentId"
  >,
): Promise<boolean> {
  const sessionKey = params.resolvedSessionKey?.trim();
  if (!sessionKey) {
    return false;
  }
  const cfg = params.cfgForAgent ?? params.cfg;
  if (isIncognitoSessionKey(sessionKey)) {
    // Memory sessions keep their ACP metadata in the session owner, not in the state database.
    const { readAcpSessionMetaAsync } = await import("../../acp/runtime/session-meta-read.js");
    return (
      (await readAcpSessionMetaAsync({ cfg, sessionKey, agentId: params.activeSessionAgentId })) !==
      undefined
    );
  }
  // Persisted sessions: Gateway already prepared the key and entry, so read only the metadata.
  const [meta] = await readAcpSessionMetaForEntries({
    cfg,
    entries: [
      {
        sessionKey,
        agentId: params.activeSessionAgentId,
        entry: params.sessionEntry ? captureAcpSessionEntryBinding(params.sessionEntry) : undefined,
      },
    ],
  });
  return meta != null;
}

export async function resolveAgentRunAdmissionModel(
  params: Pick<
    PrepareAgentRunDispatchParams,
    | "cfg"
    | "cfgForAgent"
    | "sessionEntry"
    | "resolvedSessionKey"
    | "activeSessionAgentId"
    | "providerOverride"
    | "modelOverride"
    | "allowModelOverride"
    | "lifecycleStorePath"
    | "inputProvenance"
  > & {
    request: Pick<
      PrepareAgentRunDispatchParams["request"],
      "thinking" | "internalEvents" | "modelRun" | "promptMode" | "acpTurnSource" | "lane"
    >;
    io: Pick<PrepareAgentRunDispatchParams["io"], "emitAcceptance">;
  },
) {
  const effectiveProviderOverride = params.providerOverride;
  const effectiveModelOverride = params.modelOverride;
  const effectiveThinking = params.request.thinking;
  const effectiveAllowModelOverride = params.allowModelOverride;
  const runtimeConfig = params.cfgForAgent ?? params.cfg;
  const sessionModel =
    effectiveProviderOverride?.trim() && effectiveModelOverride?.trim()
      ? undefined
      : ((await resolveGatewaySessionTurnModelRef({
          cfg: runtimeConfig,
          agentId: params.activeSessionAgentId,
          sessionKey: params.resolvedSessionKey,
          entry: params.sessionEntry,
        })) ??
        subagentRuns.getCompletionProducingRunModel(params.resolvedSessionKey, {
          internalEvents: params.request.internalEvents,
          inputProvenance: params.inputProvenance,
        }));
  const activeModel = effectiveModelOverride
    ? (resolvePersistedOverrideModelRef({
        defaultProvider: effectiveProviderOverride ?? sessionModel?.provider,
        overrideProvider: effectiveProviderOverride,
        overrideModel: effectiveModelOverride,
      }) ?? sessionModel)
    : sessionModel && {
        provider: effectiveProviderOverride ?? sessionModel.provider,
        model: sessionModel.model,
      };
  const configuredDefault = resolveSessionConfiguredDefault(
    runtimeConfig,
    params.activeSessionAgentId,
  );
  const isRawModelRun = params.request.modelRun === true || params.request.promptMode === "none";
  const runnableAcpTarget =
    !isRawModelRun &&
    !effectiveModelOverride &&
    !effectiveProviderOverride &&
    !resolvePersistedSessionRuntimeId(params.sessionEntry) &&
    (!activeModel ||
      (activeModel.provider === configuredDefault?.provider &&
        activeModel.model === configuredDefault.model))
      ? resolveRunnableConfiguredAcpTarget(runtimeConfig, params.activeSessionAgentId, {
          ...params.request,
          sessionKey: params.resolvedSessionKey,
        })
      : undefined;
  const permissionMode = params.sessionEntry?.permissionMode;
  const configuredAcpTarget =
    runnableAcpTarget &&
    !resolveAcpSenderSpawnError({
      requesterAgentId: params.activeSessionAgentId,
      targetAgentId: params.activeSessionAgentId,
      sessionPermissionPolicy: permissionMode && {
        root: resolveAgentWorkspaceDir(runtimeConfig, params.activeSessionAgentId),
        mode: permissionMode,
      },
    }) &&
    !(await resolveAcpSpawnRuntimePolicyError({
      cfg: runtimeConfig,
      requesterAgentId: params.activeSessionAgentId,
      requesterSessionKey: params.resolvedSessionKey,
    }))
      ? runnableAcpTarget
      : undefined;
  const modelSelection = {
    effectiveProviderOverride,
    effectiveModelOverride,
    effectiveThinking,
    effectiveAllowModelOverride,
    lifecycleStorePath: params.lifecycleStorePath,
    configuredAcpTarget,
  };
  if (!activeModel) {
    if (configuredAcpTarget || (!isRawModelRun && (await hasStoredAcpPlacement(params)))) {
      const providerFacts: { providerId?: string; authProviderId?: string } = {};
      return { resolvedRuntime: undefined, providerFacts, modelSelection };
    }
    params.io.emitAcceptance([
      false,
      undefined,
      errorShape(ErrorCodes.INVALID_REQUEST, NO_MODEL_CONFIGURED_MESSAGE),
    ]);
    return undefined;
  }
  const resolvedRuntime = {
    harness: resolveEffectiveAgentRuntime({
      cfg: runtimeConfig,
      provider: activeModel.provider,
      modelId: activeModel.model,
      agentId: params.activeSessionAgentId,
      sessionKey: params.resolvedSessionKey,
      sessionEntry: params.sessionEntry,
    }),
    provider: activeModel.provider,
    model: activeModel.model,
  };
  return {
    resolvedRuntime,
    providerFacts: {
      providerId: activeModel.provider,
      authProviderId: resolveProviderIdForAuth(activeModel.provider, { config: runtimeConfig }),
    },
    modelSelection,
  };
}
