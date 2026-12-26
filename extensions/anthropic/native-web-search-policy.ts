import { isOfficialAnthropicMessagesEndpoint } from "openclaw/plugin-sdk/claude-model-runtime";
import type { ProviderNativeWebSearchPolicyContext } from "openclaw/plugin-sdk/provider-model-types";

export function resolveNativeWebSearch(ctx: ProviderNativeWebSearchPolicyContext): boolean {
  const provider = ctx.config?.tools?.web?.search?.provider?.trim().toLowerCase();
  return (
    ctx.config?.tools?.web?.search?.enabled !== false &&
    (!provider || provider === "auto" || provider === "openai") &&
    ctx.provider.trim().toLowerCase() === "anthropic" &&
    ctx.api === "anthropic-messages" &&
    isOfficialAnthropicMessagesEndpoint(ctx.baseUrl)
  );
}
