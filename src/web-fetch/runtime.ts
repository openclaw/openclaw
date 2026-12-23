import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import type { OpenClawConfig } from "../config/types.js";
import { logWarn } from "../logger.js";
import type {
  PluginWebFetchProviderEntry,
  WebFetchProviderToolDefinition,
} from "../plugins/types.js";
import { resolvePluginWebFetchProviders } from "../plugins/web-fetch-providers.runtime.js";
import { getActiveRuntimeWebToolsMetadataFromState } from "../secrets/runtime-web-tools-state.js";
import type { RuntimeWebFetchMetadata } from "../secrets/runtime-web-tools.types.js";
import { resolveWebProviderConfig } from "../web/provider-runtime-shared.js";
import {
  describeAmbiguousLegacyFetchProviders,
  LEGACY_FETCH_OPT_OUT_HINT,
  describeUncheckedLegacyFetchProviders,
  legacyWebFetchCredentials,
  isWebFetchProviderConfigured,
  shouldCheckLegacyWebFetchProvider,
} from "./provider-selection.js";

export { isWebFetchProviderConfigured };

let warnedAboutUnselectedProvider = false;

type WebFetchConfig = NonNullable<NonNullable<OpenClawConfig["tools"]>["web"]>["fetch"];

type ResolveWebFetchDefinitionParams = {
  config?: OpenClawConfig;
  runtimeWebFetch?: RuntimeWebFetchMetadata;
};
type WebFetchDefinitionResolution = {
  provider: PluginWebFetchProviderEntry;
  definition: WebFetchProviderToolDefinition;
} | null;

export function listWebFetchProviders(params?: {
  config?: OpenClawConfig;
}): PluginWebFetchProviderEntry[] {
  return resolvePluginWebFetchProviders({
    config: params?.config,
  });
}

export function resolveWebFetchDefinition(
  options?: ResolveWebFetchDefinitionParams,
): WebFetchDefinitionResolution {
  const config = options?.config;
  const fetch = resolveWebProviderConfig(config, "fetch") as WebFetchConfig;
  if (fetch?.enabled === false) {
    return null;
  }
  const explicit = normalizeLowercaseStringOrEmpty(fetch?.provider);
  if (!explicit) {
    if (!warnedAboutUnselectedProvider && shouldCheckLegacyWebFetchProvider(config)) {
      const credentials = legacyWebFetchCredentials(config, listWebFetchProviders(options));
      const candidates = [...credentials.keys()];
      const [previous] = candidates;
      if (previous) {
        warnedAboutUnselectedProvider = true;
        logWarn(
          [...credentials.values()].some((value) => value !== true)
            ? `[web-fetch] Run openclaw doctor --fix to check available fetch credentials. ${describeUncheckedLegacyFetchProviders(candidates)}`
            : candidates.length > 1
              ? `[web-fetch] ${describeAmbiguousLegacyFetchProviders(candidates)}`
              : `[web-fetch] No fetch provider is selected. Earlier releases would have used ${previous} if direct fetching failed. Run openclaw doctor --fix to keep that fallback, or choose it explicitly: openclaw config set tools.web.fetch.provider ${quoteCliArg(previous)}. ${LEGACY_FETCH_OPT_OUT_HINT}`,
        );
      }
    }
    return null;
  }
  const provider = listWebFetchProviders(options).find((entry) => entry.id === explicit);
  if (!provider || !isWebFetchProviderConfigured({ provider, config })) {
    return null;
  }
  const runtimeWebFetch =
    options?.runtimeWebFetch ?? getActiveRuntimeWebToolsMetadataFromState()?.fetch;
  const definition = provider.createTool({
    config,
    fetchConfig: fetch as Record<string, unknown> | undefined,
    runtimeMetadata:
      runtimeWebFetch?.selectedProvider === provider.id ? runtimeWebFetch : undefined,
  });
  return definition ? { provider, definition } : null;
}
