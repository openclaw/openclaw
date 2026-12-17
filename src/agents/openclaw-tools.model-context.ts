import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { WebSearchProviderToolExecutionContext } from "../plugins/web-provider-types.js";
import { resolveAgentDir } from "./agent-scope.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import type { ModelFallbackAttemptProvenance } from "./model-fallback.types.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.js";
import { resolveSimpleCompletionSelectionForAgent } from "./simple-completion-selection.js";

export type ModelAwareToolContext = {
  agentDir?: string;
  preparedModelRuntime?: PreparedModelRuntimeSnapshot;
  authProfileStore?: AuthProfileStore;
  modelHasVision?: boolean;
  modelProvider?: string;
  modelId?: string;
  modelRoutingProvenance?: ModelFallbackAttemptProvenance;
  modelAuthProfileId?: string;
  webSearchModelSelection?: WebSearchProviderToolExecutionContext["modelSelection"];
  modelContextWindowTokens?: number;
  getToolResultMaxBytes?: () => number | Promise<number>;
  requesterAgentIdOverride?: string;
};

export function resolveWebSearchToolContext(
  cfg: OpenClawConfig,
  agentId: string,
  options?: ModelAwareToolContext,
): { agentDir: string; modelSelection: WebSearchProviderToolExecutionContext["modelSelection"] } {
  const configured = resolveSimpleCompletionSelectionForAgent({ cfg, agentId });
  const selected =
    options?.webSearchModelSelection ??
    (options?.modelProvider && options.modelId
      ? {
          provider: options.modelProvider,
          model: options.modelId,
          authProfileId: options.modelAuthProfileId,
        }
      : configured
        ? {
            provider: configured.provider,
            model: configured.modelId,
            authProfileId: configured.profileId,
          }
        : undefined);
  return {
    agentDir: options?.agentDir ?? resolveAgentDir(cfg, agentId),
    modelSelection: selected
      ? {
          ...selected,
          authProfileId:
            selected.authProfileId ??
            (configured &&
            selected.provider === configured.provider &&
            selected.model === configured.modelId
              ? configured.profileId
              : undefined),
        }
      : undefined,
  };
}
