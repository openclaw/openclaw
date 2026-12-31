import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { AgentHarness, AgentHarnessSupport } from "./types.js";

export function resolveAgentHarnessAutoSelectionHint(params: {
  harness: Pick<AgentHarness, "autoSelection">;
  provider: string;
}): AgentHarnessSupport | undefined {
  const providerIds = params.harness.autoSelection?.providerIds;
  if (providerIds === undefined) {
    return undefined;
  }
  const provider = normalizeProviderId(params.provider);
  if (
    Array.prototype.some.call(providerIds, (id: string) => normalizeProviderId(id) === provider)
  ) {
    return undefined;
  }
  return {
    supported: false,
    reason:
      providerIds.length === 0 ? "harness is explicit-only" : "provider is not auto-selectable",
  };
}

export function isNativeModelProviderOwner(
  harness: Pick<AgentHarness, "authBootstrap" | "autoSelection" | "modelCatalogProviderIds">,
  provider: string,
): boolean {
  const normalized = normalizeProviderId(provider);
  return (
    harness.authBootstrap === "harness" &&
    harness.autoSelection !== undefined &&
    harness.modelCatalogProviderIds?.some((id) => normalizeProviderId(id) === normalized) ===
      true &&
    resolveAgentHarnessAutoSelectionHint({ harness, provider }) === undefined
  );
}
