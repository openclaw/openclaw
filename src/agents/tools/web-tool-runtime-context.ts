import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getActiveSecretsRuntimeConfigSnapshot } from "../../secrets/runtime-state.js";
import { getActiveRuntimeWebToolsMetadataFromState } from "../../secrets/runtime-web-tools-state.js";
import type { RuntimeWebToolsMetadata } from "../../secrets/runtime-web-tools.types.js";

type WebProviderKind = "fetch" | "search";

export function resolveWebToolRuntimeContext<Kind extends WebProviderKind>(params: {
  config?: OpenClawConfig;
  runtimeMetadata?: RuntimeWebToolsMetadata[Kind];
  kind: Kind;
  lateBindRuntimeConfig?: boolean;
}) {
  const activeWebTools =
    params.lateBindRuntimeConfig === true ? getActiveRuntimeWebToolsMetadataFromState() : null;
  // Late-bound metadata wins over constructor-captured metadata for long-lived tool instances.
  const runtimeMetadata = activeWebTools?.[params.kind] ?? params.runtimeMetadata;
  const config =
    params.lateBindRuntimeConfig === true
      ? (getActiveSecretsRuntimeConfigSnapshot()?.config ?? params.config)
      : params.config;
  // Config owns an explicit selection; metadata only names the auto-detected provider.
  const providerSelectionId =
    config?.tools?.web?.[params.kind]?.provider?.trim().toLowerCase() ||
    runtimeMetadata?.selectedProvider ||
    "";
  return { config, providerSelectionId, runtimeMetadata };
}
