import {
  isAzureResponsesTransport,
  isAzureWebIQDeployment,
} from "../llm/providers/azure-hosted-web-search.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { resolveProviderPolicySurface } from "../plugins/provider-public-artifacts.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { resolveCodexNativeSearchActivation } from "./codex-native-web-search-core.js";
import {
  resolveWebSearchToolPolicy,
  type WebSearchToolPolicyParams,
} from "./web-search-tool-policy.js";

export type NativeWebSearchRoute =
  | { kind: "native"; provider: string; transport: string; label?: string }
  | { kind: "managed"; availableButOff?: string }
  | { kind: "unavailable"; reason: "model_tools_disabled" }
  | { kind: "disabled"; reason: "globally_disabled" | "tool_policy_denied" };

export function resolveNativeWebSearchRoute(
  params: WebSearchToolPolicyParams & {
    modelApi?: string;
    modelSupportsTools?: boolean;
    modelBaseUrl?: string;
    modelParams?: Record<string, unknown>;
    agentDir?: string;
    authStore?: AuthProfileStore;
    pluginMetadataSnapshot?: Pick<PluginMetadataSnapshot, "manifestRegistry">;
  },
): NativeWebSearchRoute {
  if (params.webSearchEnabled === false || params.config?.tools?.web?.search?.enabled === false) {
    return { kind: "disabled", reason: "globally_disabled" };
  }
  if (!resolveWebSearchToolPolicy(params).allowed) {
    return { kind: "disabled", reason: "tool_policy_denied" };
  }
  if (params.modelSupportsTools === false) {
    return { kind: "unavailable", reason: "model_tools_disabled" };
  }
  const provider = params.modelProvider;
  const azureTransport = isAzureResponsesTransport(provider, params.modelApi);
  if (provider && params.modelApi) {
    const resolve = resolveProviderPolicySurface(azureTransport ? "openai" : provider, {
      config: params.config,
      manifestRegistry: params.pluginMetadataSnapshot?.manifestRegistry,
    })?.resolveNativeWebSearch;
    const route = {
      config: params.config,
      provider,
      modelId: params.modelId,
      api: params.modelApi,
      baseUrl: params.modelBaseUrl ?? params.config?.models?.providers?.[provider]?.baseUrl,
      modelParams: params.modelParams,
    };
    if (resolve?.(route)) {
      return {
        kind: "native",
        provider,
        transport: params.modelApi,
        ...(azureTransport || provider === "microsoft-foundry"
          ? { label: "Microsoft Web IQ" }
          : {}),
      };
    }
    if (
      resolve &&
      params.config?.tools?.web?.search?.azureWebIQ?.enabled !== true &&
      isAzureWebIQDeployment(route)
    ) {
      return { kind: "managed", availableButOff: "Microsoft Web IQ" };
    }
  }
  if (resolveCodexNativeSearchActivation(params).state === "native_active") {
    return { kind: "native", provider: "openai", transport: "openai-chatgpt-responses" };
  }
  return { kind: "managed" };
}
