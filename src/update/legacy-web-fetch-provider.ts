import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  coerceSecretRef,
  isLegacySecretRefEnvMarker,
  type SecretRef,
} from "../config/types.secrets.js";
import { compareOpenClawVersions } from "../config/version.js";
import {
  completeWebFetchProviderMigration,
  requiresGatewayOnlyWebFetch,
} from "../config/web-fetch-upgrade-routing.js";
import { sortPluginEntriesForAutoDetect } from "../plugins/plugin-entry-order.js";
import type { PluginWebFetchProviderEntry } from "../plugins/web-provider-types.js";
import { secretRefKey } from "../secrets/ref-contract.js";
import type { SecretRefResolveCache } from "../secrets/resolve-types.js";
import { readObjectPath } from "../shared/dot-path.js";
import { normalizeOptionalSecretInput } from "../utils/normalize-secret-input.js";
import { VERSION } from "../version.js";
import { readWebProviderEnvValue } from "../web/provider-runtime-shared.js";
import {
  LAST_CREDENTIAL_ORDERED_FETCH_RELEASE,
  readUnrankedWebFetchHistory,
} from "./legacy-web-fetch-history.js";

export function legacyWebFetchOrigin(
  config: OpenClawConfig,
  writer?: string | null,
): "legacy" | "current" | "read-writer" | "ambiguous" {
  if (
    config.meta?.migrations?.webFetchProvider ||
    config.plugins?.enabled === false ||
    config.tools?.web?.fetch?.enabled === false
  ) {
    return "current";
  }
  const authored = config.meta?.lastTouchedVersion ?? config.wizard?.lastRunVersion;
  const inLegacyRange = (version: string | null | undefined) =>
    (compareOpenClawVersions(version, LAST_CREDENTIAL_ORDERED_FETCH_RELEASE) ?? 1) <= 0;
  if (
    (!authored || authored === VERSION) &&
    inLegacyRange(VERSION) &&
    requiresGatewayOnlyWebFetch(config)
  ) {
    if (writer === undefined) {
      return "read-writer";
    }
    if (writer === VERSION || (!writer && authored === VERSION)) {
      return "ambiguous";
    }
  }
  if (authored && inLegacyRange(authored)) {
    return "legacy";
  }
  if (authored && (compareOpenClawVersions(authored, VERSION) ?? 1) > 0) {
    return "current";
  }
  if (writer === undefined) {
    return "read-writer";
  }
  return inLegacyRange(writer) && writer !== VERSION ? "legacy" : "current";
}

function legacyFetchCredential(
  provider: PluginWebFetchProviderEntry,
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): true | SecretRef | null | undefined {
  const defaults = config.secrets?.defaults;
  const primary =
    provider.getConfiguredCredentialValue?.(config) ??
    provider.getCredentialValue(config.tools?.web?.fetch);
  let value = primary;
  const legacyPath = `tools.web.fetch.${provider.id}.apiKey`;
  let paths = [provider.credentialPath, legacyPath];
  if (!coerceSecretRef(primary, defaults) && !normalizeOptionalSecretInput(primary)) {
    if (readWebProviderEnvValue(provider.envVars, env)) {
      return true;
    }
    const fallback = provider.getConfiguredCredentialFallback?.(config);
    value = fallback?.value;
    paths = fallback ? [fallback.path] : [];
  }
  if (isLegacySecretRefEnvMarker(value)) {
    return null;
  }
  const ref = coerceSecretRef(value, defaults);
  if (!ref) {
    return normalizeOptionalSecretInput(value) ? true : undefined;
  }
  if (ref.source === "env" && !provider.envVars.includes(ref.id)) {
    return null;
  }
  const authored = paths.some((path) => {
    if (!(path.startsWith(`plugins.entries.${provider.pluginId}.config.`) || path === legacyPath)) {
      return false;
    }
    const stored = coerceSecretRef(readObjectPath(config, path.split("."), "canonical"), defaults);
    return stored && secretRefKey(stored) === secretRefKey(ref);
  });
  return authored ? ref : null;
}

function describeUncertainFetchChoice(reason: string, ids: readonly string[]): string {
  const select = ids.length
    ? ids
        .toSorted()
        .map((id) => "openclaw config set tools.web.fetch.provider " + quoteCliArg(id))
        .join(" or ")
    : "openclaw infer web providers, then openclaw config set tools.web.fetch.provider <id>";
  return (
    reason +
    ". Your fetch selection was not changed. To retain the fallback you used, run " +
    select +
    ". To record no plugin fallback, run openclaw config unset tools.web.fetch.provider."
  );
}

export function describeLegacyWebFetchSourceEdit(provider: string): string {
  return `The fetch fallback cannot be saved automatically. In the authoritative config, set tools.web.fetch.provider to ${JSON.stringify(provider)} to preserve it. Without that selection, web fetch will not use the plugin.`;
}

export async function inspectLegacyWebFetchSourceEdit(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  stateAppVersion?: string | null,
  needsSourceEdit?: () => boolean,
): Promise<string | undefined> {
  const repair = await preserveLegacyWebFetchProvider(config, env, stateAppVersion);
  const provider = repair.config.tools?.web?.fetch?.provider;
  return provider && repair.changes.length && (needsSourceEdit?.() ?? true)
    ? describeLegacyWebFetchSourceEdit(provider)
    : repair.warnings?.[0];
}

export async function preserveLegacyWebFetchProvider(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  stateAppVersion?: string | null,
  verifiedFresh = false,
): Promise<{ config: OpenClawConfig; changes: string[]; warnings?: string[] }> {
  const unchanged = { config, changes: [] };
  const web = config.tools?.web;
  const fetch = web?.fetch;
  const noFallback = () => ({
    config: completeWebFetchProviderMigration(config),
    changes: [
      "Recorded that no previous web fetch fallback needs migration. No provider was selected.",
    ],
  });
  let writer = stateAppVersion;
  let origin = legacyWebFetchOrigin(config, writer);
  if (origin === "read-writer") {
    const { readExistingStateWriterVersion } = await import("../state/existing-state-writer.js");
    writer = (await readExistingStateWriterVersion(env)) ?? null;
    origin = legacyWebFetchOrigin(config, writer);
  }
  if (origin === "current") {
    return verifiedFresh &&
      config.plugins?.enabled !== false &&
      fetch?.enabled !== false &&
      requiresGatewayOnlyWebFetch(config)
      ? noFallback()
      : unchanged;
  }
  const { resolvePluginWebFetchProvidersAsync } =
    await import("../plugins/web-fetch-providers.runtime.js");
  const entries = await resolvePluginWebFetchProvidersAsync({ config, env });
  if (origin === "ambiguous") {
    return {
      ...unchanged,
      warnings: [
        describeUncertainFetchChoice(
          "The earlier writer and this build report the same version (" +
            VERSION +
            "); OpenClaw cannot verify which fetch fallback was previously used",
          entries.map((entry) => entry.id),
        ),
      ],
    };
  }
  const saved = normalizeLowercaseStringOrEmpty(fetch?.provider);
  if (saved && entries.some((entry) => entry.id === saved)) {
    return unchanged;
  }
  const unranked = entries.filter((entry) => !Number.isFinite(entry.autoDetectOrder));
  const history = unranked.length
    ? await readUnrankedWebFetchHistory(unranked, env, writer)
    : undefined;
  const unresolved = unranked.filter(
    (entry) =>
      !history?.has(entry.id) ||
      history.get(entry.id) === "unknown" ||
      (history.get(entry.id) === "verified" && entry.autoDetectOrder != null),
  );
  if (unresolved.length) {
    return {
      ...unchanged,
      warnings: [
        describeUncertainFetchChoice(
          "OpenClaw cannot verify whether these unranked fetch registrations were eligible on the earlier release: " +
            unresolved.map((entry) => JSON.stringify(entry.id)).join(", "),
          entries.map((entry) => entry.id),
        ),
      ],
    };
  }
  const ranked = sortPluginEntriesForAutoDetect(
    entries.filter((entry) => history?.get(entry.id) !== "introduced"),
  );
  let confirmedKeyless = entries.length > 0;
  const cache: SecretRefResolveCache = {};
  for (const entry of ranked) {
    const credential = legacyFetchCredential(entry, config, env);
    if (!credential) {
      confirmedKeyless &&= credential !== null;
      continue;
    }
    if (credential !== true) {
      if (credential.source === "exec") {
        return {
          ...unchanged,
          warnings: [
            `The legacy fetch provider ${entry.id} uses an executable credential. OpenClaw did not run it or change your selection. To use ${entry.id}, set tools.web.fetch.provider to ${JSON.stringify(entry.id)} in the authoritative config, or run openclaw config set tools.web.fetch.provider ${quoteCliArg(entry.id)}. To decline fallback, run openclaw config unset tools.web.fetch.provider.`,
          ],
        };
      }
      const { resolveSecretRefValuesSettledByProvider } = await import("../secrets/resolve.js");
      const { resolved } = await resolveSecretRefValuesSettledByProvider([credential], {
        config,
        env,
        cache,
      });
      if (!normalizeOptionalSecretInput(resolved.get(secretRefKey(credential)))) {
        confirmedKeyless = false;
        continue;
      }
    }
    const provider = entry.id;
    if (saved) {
      return {
        ...unchanged,
        warnings: [
          `Your saved fetch provider ${JSON.stringify(saved)} is unavailable. Earlier releases could fall back to ${provider}; your saved choice was not changed. Restore its plugin, or set tools.web.fetch.provider to ${JSON.stringify(provider)} in the authoritative config to use that fallback. To decline fallback, run openclaw config unset tools.web.fetch.provider.`,
        ],
      };
    }
    return {
      config: {
        ...completeWebFetchProviderMigration(config),
        tools: { ...config.tools, web: { ...web, fetch: { ...fetch, provider } } },
      },
      changes: [
        `Set tools.web.fetch.provider to ${provider}. Earlier releases selected it automatically from the available keys. To change it, run openclaw config set tools.web.fetch.provider <id>; to clear it, run openclaw config unset tools.web.fetch.provider.`,
      ],
    };
  }
  return confirmedKeyless && !saved ? noFallback() : unchanged;
}
