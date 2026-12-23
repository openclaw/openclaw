import type { OpenClawConfig } from "../config/types.openclaw.js";
import { compareOpenClawVersions } from "../config/version.js";
import { sortPluginEntriesForAutoDetect } from "../plugins/plugin-entry-order.js";
import type { PluginWebFetchProviderEntry } from "../plugins/web-provider-types.js";
import { VERSION } from "../version.js";
import {
  hasWebProviderEntryCredential,
  readWebProviderEnvValue,
} from "../web/provider-runtime-shared.js";

type FetchCredentialProvider = Pick<
  PluginWebFetchProviderEntry,
  | "envVars"
  | "getConfiguredCredentialFallback"
  | "getConfiguredCredentialValue"
  | "getCredentialValue"
  | "requiresCredential"
>;

export function isWebFetchProviderConfigured(params: {
  provider: FetchCredentialProvider;
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const { provider, config, env } = params;
  return hasWebProviderEntryCredential({
    provider: {
      ...provider,
      getConfiguredCredentialValue: () =>
        provider.getConfiguredCredentialValue?.(config) ??
        provider.getCredentialValue(config?.tools?.web?.fetch),
    },
    config,
    resolveEnvValue: () => readWebProviderEnvValue(provider.envVars, env),
  });
}

const LAST_CREDENTIAL_ORDERED_FETCH_RELEASE = "2026.12.21-beta.1";

export function shouldCheckLegacyWebFetchProvider(
  config: OpenClawConfig | undefined,
  stateAppVersion?: string,
): boolean {
  const fetch = config?.tools?.web?.fetch;
  const version = config?.meta?.lastTouchedVersion ?? config?.wizard?.lastRunVersion;
  return Boolean(
    config &&
    !config.meta?.migrations?.webFetchProvider &&
    config.plugins?.enabled !== false &&
    fetch?.enabled !== false &&
    fetch?.provider === undefined &&
    (compareOpenClawVersions(version ?? stateAppVersion, LAST_CREDENTIAL_ORDERED_FETCH_RELEASE) ??
      1) <= 0 &&
    (version !== undefined || (compareOpenClawVersions(stateAppVersion, VERSION) ?? 0) < 0),
  );
}

export function findLegacyWebFetchProvider(
  config: OpenClawConfig | undefined,
  providers: readonly PluginWebFetchProviderEntry[],
  env?: NodeJS.ProcessEnv,
): string | undefined {
  const ordered = sortPluginEntriesForAutoDetect(
    providers.map((entry) => ({
      entry,
      id: entry.id,
      pluginId: entry.pluginId,
      autoDetectOrder:
        entry.id === "firecrawl" && entry.pluginId === "firecrawl" ? 50 : entry.autoDetectOrder,
    })),
  );
  return ordered.find(({ entry }) =>
    isWebFetchProviderConfigured({ provider: { ...entry, requiresCredential: true }, config, env }),
  )?.id;
}
