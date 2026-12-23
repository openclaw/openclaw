import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveProviderPolicySurface } from "../plugins/provider-public-artifacts.js";
import { hasGatewayToolPolicyGate } from "./execution-authority.js";
import { supportsModelTools } from "./model-tool-support.js";

export function supportsNativeWebFetch(
  config: OpenClawConfig | undefined,
  model:
    | {
        provider?: string;
        id?: string;
        api?: string;
        baseUrl?: string;
        params?: Record<string, unknown>;
        compat?: unknown;
      }
    | undefined,
): boolean {
  if (
    !model?.provider ||
    model.api !== "anthropic-messages" ||
    !supportsModelTools(model) ||
    hasGatewayToolPolicyGate("web_fetch")
  ) {
    return false;
  }
  return (
    resolveProviderPolicySurface(model.provider, { config })?.resolveNativeWebFetch?.({
      config,
      provider: model.provider,
      modelId: model.id,
      api: model.api,
      baseUrl: model.baseUrl,
      modelParams: model.params,
    }) === true
  );
}
