import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ContextEngineRuntimeContext } from "../../context-engine/types.js";
import { resolveBoundAgentIdForSession } from "../session-agent-binding.js";

export function resolveContextEngineCapabilities(params: {
  config?: OpenClawConfig;
  sessionKey?: string;
  explicitAgentId?: string;
  authProfileId?: string;
  requiredAuthProfileId?: string;
  provider?: string;
  model?: string;
  contextEnginePluginId?: string;
  purpose: string;
  abortSignal?: AbortSignal;
}): Pick<ContextEngineRuntimeContext, "llm"> {
  const sessionKey = normalizeOptionalString(params.sessionKey);
  const agentId = resolveBoundAgentIdForSession({
    config: params.config,
    sessionKey,
    agentId: params.explicitAgentId,
  });
  const contextEnginePluginId = normalizeOptionalString(params.contextEnginePluginId);
  return {
    llm: {
      complete: async (request) => {
        const { createRuntimeLlm } = await import("../../plugins/runtime/runtime-llm.runtime.js");
        params.abortSignal?.throwIfAborted();
        return await createRuntimeLlm({
          getConfig: () => params.config,
          authority: {
            caller: { kind: "context-engine", id: params.purpose },
            requiresBoundAgent: true,
            ...(sessionKey ? { sessionKey } : {}),
            ...(agentId ? { agentId } : {}),
            ...(params.authProfileId ? { preferredProfile: params.authProfileId } : {}),
            ...(params.requiredAuthProfileId
              ? {
                  requiredAuthProfileId: params.requiredAuthProfileId,
                  ...(params.provider && params.model
                    ? { defaultModel: `${params.provider}/${params.model}` }
                    : {}),
                }
              : {}),
            ...(contextEnginePluginId ? { pluginIdForPolicy: contextEnginePluginId } : {}),
            allowAgentIdOverride: false,
            allowModelOverride: false,
            allowComplete: true,
          },
        }).complete({
          ...request,
          ...(params.abortSignal
            ? {
                signal: request.signal
                  ? AbortSignal.any([request.signal, params.abortSignal])
                  : params.abortSignal,
              }
            : {}),
        });
      },
    },
  };
}
