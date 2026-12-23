import { supportsAzureHostedWebSearch } from "openclaw/plugin-sdk/provider-model-metadata";
import type { ProviderNativeWebSearchPolicyContext } from "openclaw/plugin-sdk/provider-model-types";
import { isOpenAIApiBaseUrl } from "./base-url.js";

export function resolveNativeWebSearch(ctx: ProviderNativeWebSearchPolicyContext): boolean {
  if (ctx.provider === "azure-openai" || ctx.provider === "azure-openai-responses") {
    return supportsAzureHostedWebSearch(ctx);
  }
  const provider = ctx.config?.tools?.web?.search?.provider?.trim().toLowerCase();
  return (
    ctx.config?.tools?.web?.search?.enabled !== false &&
    (!provider || provider === "auto" || provider === "openai") &&
    ctx.api === "openai-responses" &&
    ctx.provider.trim().toLowerCase() === "openai" &&
    (!ctx.baseUrl || isOpenAIApiBaseUrl(ctx.baseUrl))
  );
}
