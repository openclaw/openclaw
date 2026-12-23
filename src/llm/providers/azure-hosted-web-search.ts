import type { ProviderNativeWebSearchPolicyContext } from "../../plugin-sdk/provider-model-types.js";

const supportedModels = new Set([
  "gpt-4o",
  "gpt-4o-mini",
  "gpt-4.1",
  "gpt-4.1-mini",
  "gpt-4.1-nano",
  "gpt-5",
  "gpt-5-mini",
  "gpt-5-nano",
  "gpt-5-codex",
  "gpt-5-pro",
  "gpt-5.1",
  "gpt-5.1-codex",
  "gpt-5.1-codex-mini",
  "gpt-5.1-codex-max",
  "gpt-5.2",
  "gpt-5.2-codex",
  "gpt-5.3-codex",
  "gpt-5.4",
  "gpt-5.4-mini",
  "gpt-5.4-nano",
  "gpt-5.4-pro",
  "gpt-5.5",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "gpt-6.3-astra",
  "gpt-chat-latest",
]);
const resourceHost =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:openai\.azure\.com|services\.ai\.azure\.com|cognitiveservices\.azure\.com)$/u;

export function isAzureResponsesTransport(provider?: string, api?: string): boolean {
  return (
    api === "azure-openai-responses" &&
    (provider === "azure-openai" || provider === "azure-openai-responses")
  );
}

export function supportsAzureHostedWebSearch(ctx: ProviderNativeWebSearchPolicyContext): boolean {
  const search = ctx.config?.tools?.web?.search;
  return (
    search?.azureWebIQ?.enabled === true &&
    search.enabled !== false &&
    (!search.provider || search.provider === "auto") &&
    isAzureWebIQDeployment(ctx)
  );
}

export function isAzureWebIQDeployment(ctx: ProviderNativeWebSearchPolicyContext): boolean {
  const foundry = ctx.provider === "microsoft-foundry" && ctx.api === "openai-responses";
  const azure = isAzureResponsesTransport(ctx.provider, ctx.api);
  if (!foundry && !azure) {
    return false;
  }
  const url = URL.parse(ctx.baseUrl ?? "");
  if (
    !url ||
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !resourceHost.test(url.hostname) ||
    (url.pathname !== "/openai/v1" && url.pathname !== "/openai/v1/")
  ) {
    return false;
  }
  if (azure) {
    const version = process.env.AZURE_OPENAI_API_VERSION?.trim();
    const override = process.env.AZURE_OPENAI_BASE_URL?.trim();
    const resource = process.env.AZURE_OPENAI_RESOURCE_NAME?.trim();
    if (
      (version && version !== "v1" && version !== "preview") ||
      (override && override.replace(/\/$/u, "") !== url.href.replace(/\/$/u, "")) ||
      (!override && resource && url.hostname !== resource + ".openai.azure.com")
    ) {
      return false;
    }
  }
  const backing = ctx.modelParams?.canonicalModelId;
  const model = typeof backing === "string" ? backing.toLowerCase() : ctx.modelId;
  if (foundry && (!backing || (model === "gpt-5" && ctx.modelId !== model))) {
    return false;
  }
  return typeof model === "string" && supportedModels.has(model);
}
