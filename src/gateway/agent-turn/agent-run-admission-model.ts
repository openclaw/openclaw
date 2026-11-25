import { resolvePersistedOverrideModelRef } from "../../agents/model-selection.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import { resolveGatewaySessionTurnModelRef } from "../session-utils-store-lineage.js";
import { resolveSessionModelRef } from "../session-utils.js";
import type { PrepareAgentRunDispatchParams } from "./agent-run-admission-types.js";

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
  > & { request: Pick<PrepareAgentRunDispatchParams["request"], "thinking"> },
) {
  const effectiveProviderOverride = params.providerOverride;
  const effectiveModelOverride = params.modelOverride;
  const effectiveThinking = params.request.thinking;
  const effectiveAllowModelOverride = params.allowModelOverride;
  const runtimeConfig = params.cfgForAgent ?? params.cfg;
  const sessionModel =
    effectiveProviderOverride?.trim() && effectiveModelOverride?.trim()
      ? resolveSessionModelRef(runtimeConfig, params.sessionEntry, params.activeSessionAgentId)
      : (
          await resolveGatewaySessionTurnModelRef({
            cfg: runtimeConfig,
            agentId: params.activeSessionAgentId,
            sessionKey: params.resolvedSessionKey,
            entry: params.sessionEntry,
          })
        ).modelRef;
  const activeModel = effectiveModelOverride
    ? (resolvePersistedOverrideModelRef({
        defaultProvider: effectiveProviderOverride ?? sessionModel.provider,
        overrideProvider: effectiveProviderOverride,
        overrideModel: effectiveModelOverride,
      }) ?? sessionModel)
    : {
        provider: effectiveProviderOverride ?? sessionModel.provider,
        model: sessionModel.model,
      };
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
    effectiveProviderOverride,
    effectiveModelOverride,
    effectiveThinking,
    effectiveAllowModelOverride,
    resolvedRuntime,
    lifecycleStorePath: params.lifecycleStorePath,
  };
}
