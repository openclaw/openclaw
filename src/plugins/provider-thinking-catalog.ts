import type {
  ProviderDefaultThinkingPolicyContext,
  ProviderThinkingProfile,
} from "./provider-thinking.types.js";
import type { PluginRegistry } from "./registry-types.js";

export type PreparedThinkingPolicy = Readonly<{
  resolve: (
    context: ProviderDefaultThinkingPolicyContext,
  ) => ProviderThinkingProfile | null | undefined;
  pluginRegistry?: PluginRegistry;
}>;

export const PREPARED_THINKING_POLICY = Symbol("preparedThinkingPolicy");
export type ThinkingCatalogPolicyCarrier = object & {
  [PREPARED_THINKING_POLICY]?: PreparedThinkingPolicy | null;
};
