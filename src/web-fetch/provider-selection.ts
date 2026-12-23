import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  coerceSecretRef,
  isLegacySecretRefEnvMarker,
  type SecretRef,
} from "../config/types.secrets.js";
import { compareOpenClawVersions } from "../config/version.js";
import type { PluginWebFetchProviderEntry } from "../plugins/web-provider-types.js";
import { secretRefKey } from "../secrets/ref-contract.js";
import { readObjectPath } from "../shared/dot-path.js";
import { normalizeOptionalSecretInput } from "../utils/normalize-secret-input.js";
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
}): boolean {
  const { provider, config } = params;
  return hasWebProviderEntryCredential({
    provider: {
      envVars: provider.envVars,
      requiresCredential: provider.requiresCredential,
      getConfiguredCredentialFallback: provider.getConfiguredCredentialFallback,
      getConfiguredCredentialValue: () =>
        provider.getConfiguredCredentialValue?.(config) ??
        provider.getCredentialValue(config?.tools?.web?.fetch),
    },
    config,
    resolveEnvValue: () => readWebProviderEnvValue(provider.envVars),
  });
}

const LAST_CREDENTIAL_ORDERED_FETCH_RELEASE = "2026.12.21-beta.1";

function isLegacyWebFetchRepairCandidate(config: OpenClawConfig | undefined): boolean {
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
): boolean | undefined {
  if (!isLegacyWebFetchRepairCandidate(config)) {
    return false;
  }
  const configVersion = config?.meta?.lastTouchedVersion ?? config?.wizard?.lastRunVersion;
  if (configVersion !== undefined) {
    if ((compareOpenClawVersions(configVersion, LAST_CREDENTIAL_ORDERED_FETCH_RELEASE) ?? 1) <= 0) {
      return true;
    }
    if ((compareOpenClawVersions(configVersion, VERSION) ?? 1) > 0) {
      return false;
    }
  }
  return stateAppVersion === undefined
    ? undefined
    : (compareOpenClawVersions(stateAppVersion, LAST_CREDENTIAL_ORDERED_FETCH_RELEASE) ?? 1) <= 0 &&
        compareOpenClawVersions(stateAppVersion, VERSION) !== 0;
}

export function legacyWebFetchCredentials(
  config: OpenClawConfig | undefined,
  providers: readonly PluginWebFetchProviderEntry[],
  env?: NodeJS.ProcessEnv,
): Map<string, true | SecretRef> {
  const credentials = new Map<string, true | SecretRef>();
  const defaults = config?.secrets?.defaults;
  for (const provider of providers) {
    const primary =
      provider.getConfiguredCredentialValue?.(config) ??
      provider.getCredentialValue(config?.tools?.web?.fetch);
    let value = primary;
    const legacyPath = `tools.web.fetch.${provider.id}.apiKey`;
    let paths = [provider.credentialPath, legacyPath];
    if (!coerceSecretRef(primary, defaults) && !normalizeOptionalSecretInput(primary)) {
      if (readWebProviderEnvValue(provider.envVars, env)) {
        credentials.set(provider.id, true);
        continue;
      }
      const fallback = provider.getConfiguredCredentialFallback?.(config);
      value = fallback?.value;
      paths = fallback ? [fallback.path] : [];
    }
    if (isLegacySecretRefEnvMarker(value)) {
      continue;
    }
    const ref = coerceSecretRef(value, defaults);
    if (!ref) {
      if (normalizeOptionalSecretInput(value)) {
        credentials.set(provider.id, true);
      }
      continue;
    }
    if (ref.source === "env" && !provider.envVars.includes(ref.id)) {
      continue;
    }
    if (
      paths.some((path) => {
        if (
          !(path.startsWith(`plugins.entries.${provider.pluginId}.config.`) || path === legacyPath)
        ) {
          return false;
        }
        const authored = coerceSecretRef(
          readObjectPath(config, path.split("."), "canonical"),
          defaults,
        );
        return authored && secretRefKey(authored) === secretRefKey(ref);
      })
    ) {
      credentials.set(provider.id, ref);
    }
  }
  return credentials;
}

export const LEGACY_FETCH_OPT_OUT_HINT =
  "To choose none, run openclaw config unset tools.web.fetch.provider.";

export function describeUncheckedLegacyFetchProviders(ids: readonly string[]): string {
  const commands = ids.map(
    (id) => `openclaw config set tools.web.fetch.provider ${quoteCliArg(id)}`,
  );
  return `No provider was selected. To choose one, run one of: ${commands.join(" or ")}. ${LEGACY_FETCH_OPT_OUT_HINT}`;
}

export function describeAmbiguousLegacyFetchProviders(ids: readonly string[]): string {
  return `Several fetch providers have credentials (${ids.join(", ")}); the previous fallback was not saved. ${describeUncheckedLegacyFetchProviders(ids)}`;
}
