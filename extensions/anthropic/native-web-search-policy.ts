import {
  allowsAnthropicHostedWebFetch,
  isOfficialAnthropicMessagesEndpoint,
} from "openclaw/plugin-sdk/claude-model-runtime";
import type { ProviderNativeWebSearchPolicyContext } from "openclaw/plugin-sdk/provider-model-types";

function isDirectMessagesRoute(ctx: ProviderNativeWebSearchPolicyContext): boolean {
  return (
    ctx.provider.trim().toLowerCase() === "anthropic" &&
    ctx.api === "anthropic-messages" &&
    isOfficialAnthropicMessagesEndpoint(ctx.baseUrl)
  );
}

export function resolveNativeWebSearch(ctx: ProviderNativeWebSearchPolicyContext): boolean {
  const provider = ctx.config?.tools?.web?.search?.provider?.trim().toLowerCase();
  return (
    ctx.config?.tools?.web?.search?.enabled !== false &&
    (!provider || provider === "auto" || provider === "openai") &&
    isDirectMessagesRoute(ctx)
  );
}

export function resolveNativeWebFetch(ctx: ProviderNativeWebSearchPolicyContext): boolean {
  return allowsAnthropicHostedWebFetch(ctx.config) && isDirectMessagesRoute(ctx);
}
