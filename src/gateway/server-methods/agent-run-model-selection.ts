import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { updateChatRunProvider } from "../chat-abort.js";
import type { GatewayContextResolver } from "./types.js";

export function createAgentRunModelSelectionHandler(params: {
  runId: string;
  resolveGatewayContext?: GatewayContextResolver;
  cfg: OpenClawConfig;
  cfgForAgent?: OpenClawConfig;
}): (selection: { provider: string; model: string }) => void {
  return ({ provider }) => {
    updateChatRunProvider({
      runId: params.runId,
      resolveGatewayContext: params.resolveGatewayContext,
      providerId: provider,
      authProviderId: resolveProviderIdForAuth(provider, {
        config: params.cfgForAgent ?? params.cfg,
      }),
    });
  };
}
