import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { compareOpenClawVersions } from "../config/version.js";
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

function hasFetchCredential(params: {
  requireCredential?: boolean;
  provider: FetchCredentialProvider;
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const { provider, config, env } = params;
  return hasWebProviderEntryCredential({
    provider: {
      envVars: provider.envVars,
      requiresCredential: params.requireCredential ?? provider.requiresCredential,
      getConfiguredCredentialFallback: provider.getConfiguredCredentialFallback,
      getConfiguredCredentialValue: () =>
        provider.getConfiguredCredentialValue?.(config) ??
        provider.getCredentialValue(config?.tools?.web?.fetch),
    },
    config,
    resolveEnvValue: () => readWebProviderEnvValue(provider.envVars, env),
  });
}

export function isWebFetchProviderConfigured(params: {
  provider: FetchCredentialProvider;
  config?: OpenClawConfig;
}): boolean {
  return hasFetchCredential(params);
}

const LAST_CREDENTIAL_ORDERED_FETCH_RELEASE = "2026.12.21-beta.1";

export function isLegacyWebFetchRepairCandidate(config: OpenClawConfig | undefined): boolean {
  const fetch = config?.tools?.web?.fetch;
  return Boolean(
    config &&
    !config.meta?.migrations?.webFetchProvider &&
    config.plugins?.enabled !== false &&
    fetch?.enabled !== false &&
    !normalizeLowercaseStringOrEmpty(fetch?.provider),
  );
}

export function shouldCheckLegacyWebFetchProvider(
  config: OpenClawConfig | undefined,
  stateAppVersion?: string | null,
): boolean {
  const configVersion = config?.meta?.lastTouchedVersion ?? config?.wizard?.lastRunVersion;
  const writer = configVersion ?? stateAppVersion;
  return (
    isLegacyWebFetchRepairCandidate(config) &&
    (compareOpenClawVersions(writer, LAST_CREDENTIAL_ORDERED_FETCH_RELEASE) ?? 1) <= 0 &&
    (configVersion !== undefined || compareOpenClawVersions(writer, VERSION) !== 0)
  );
}

export function listLegacyWebFetchProviderIds(
  config: OpenClawConfig | undefined,
  providers: readonly PluginWebFetchProviderEntry[],
  env?: NodeJS.ProcessEnv,
): string[] {
  return [
    ...new Set(
      providers
        .filter((provider) =>
          hasFetchCredential({ provider, config, env, requireCredential: true }),
        )
        .map((provider) => provider.id),
    ),
  ];
}

export function describeAmbiguousLegacyFetchProviders(ids: readonly string[]): string {
  const commands = ids.map(
    (id) => `openclaw config set tools.web.fetch.provider ${quoteCliArg(id)}`,
  );
  return `Several fetch providers have credentials (${ids.join(", ")}); the previous fallback was not saved. No provider was selected. To choose one, run one of: ${commands.join(" or ")}.`;
}
