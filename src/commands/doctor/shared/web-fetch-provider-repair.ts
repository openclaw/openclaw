import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { quoteCliArg } from "../../../cli/quote-cli-arg.js";
import { containsConfigIncludeDirective } from "../../../config/io.read-helpers.js";
import { configRepairMountRefusal } from "../../../config/mutate.js";
import { resolveIsConfigReadOnly } from "../../../config/paths.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import {
  coerceSecretRef,
  isLegacySecretRefEnvMarker,
  type SecretRef,
} from "../../../config/types.secrets.js";
import { compareOpenClawVersions } from "../../../config/version.js";
import { completeWebFetchProviderMigration } from "../../../config/web-fetch-upgrade-routing.js";
import type { PluginWebFetchProviderEntry } from "../../../plugins/web-provider-types.js";
import { secretRefKey } from "../../../secrets/ref-contract.js";
import type { SecretRefResolveCache } from "../../../secrets/resolve-types.js";
import { readObjectPath } from "../../../shared/dot-path.js";
import { normalizeOptionalSecretInput } from "../../../utils/normalize-secret-input.js";
import { VERSION } from "../../../version.js";
import { readWebProviderEnvValue } from "../../../web/provider-runtime-shared.js";

type Advisory = { warning: string; retry?: { lastTouchedVersionOverride?: string } };
type Decision = { pin: string } | Advisory | "complete" | undefined;
const LAST_CREDENTIAL_ORDERED_FETCH_RELEASE = "2026.12.19";
const isLegacy = (version: string | null | undefined) =>
  (compareOpenClawVersions(version, LAST_CREDENTIAL_ORDERED_FETCH_RELEASE) ?? 1) <= 0;

function credential(
  entry: PluginWebFetchProviderEntry,
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  authored: unknown,
  retry: boolean,
): "ambient" | "bound" | SecretRef | null | undefined {
  const defaults = config.secrets?.defaults;
  const legacyPath = `tools.web.fetch.${entry.id}.apiKey`;
  let value =
    entry.getConfiguredCredentialValue?.(config) ??
    entry.getCredentialValue(config.tools?.web?.fetch);
  let paths = [entry.credentialPath, legacyPath];
  if (!coerceSecretRef(value, defaults) && !normalizeOptionalSecretInput(value)) {
    if (readWebProviderEnvValue(entry.envVars, env)) {
      return "ambient";
    }
    const fallback = entry.getConfiguredCredentialFallback?.(config);
    value = fallback?.value;
    paths = fallback ? [fallback.path] : [];
  }
  if (isLegacySecretRefEnvMarker(value)) {
    return null;
  }
  const owned = paths
    .filter((p) => p === legacyPath || p.startsWith(`plugins.entries.${entry.pluginId}.config.`))
    .map((p) => p.split("."));
  const ref = coerceSecretRef(value, defaults);
  if (!ref) {
    if (!normalizeOptionalSecretInput(value)) {
      return undefined;
    }
    return owned.some((path) => readObjectPath(authored, path, "canonical") === value)
      ? "bound"
      : "ambient";
  }
  if (ref.source === "env" && !entry.envVars.includes(ref.id)) {
    return null;
  }
  const matches = (source: unknown, path: string[]) => {
    const stored = coerceSecretRef(readObjectPath(source, path, "canonical"), defaults);
    return stored && secretRefKey(stored) === secretRefKey(ref);
  };
  return owned.some((path) => matches(config, path) && (!retry || matches(authored, path)))
    ? ref
    : null;
}

async function planFetchRepair(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  writer: string | null | undefined,
  fresh = false,
  authored?: unknown,
): Promise<Decision> {
  const fetch = config.tools?.web?.fetch;
  if (
    config.meta?.migrations?.webFetchProvider ||
    config.plugins?.enabled === false ||
    fetch?.enabled === false
  ) {
    return undefined;
  }
  const touched = config.meta?.lastTouchedVersion ?? config.wizard?.lastRunVersion;
  if (touched && !isLegacy(touched) && (compareOpenClawVersions(touched, VERSION) ?? 1) > 0) {
    return undefined;
  }
  const state =
    writer === undefined
      ? ((await (
          await import("../../../state/existing-state-writer.js")
        ).readExistingStateWriterVersion(env)) ?? null)
      : writer;
  const saved = normalizeLowercaseStringOrEmpty(fetch?.provider);
  const collision =
    isLegacy(VERSION) &&
    (!touched || touched === VERSION) &&
    (state === VERSION || (!state && touched === VERSION));
  const oldWriter = state !== VERSION && isLegacy(state);
  if (!collision && !oldWriter && !isLegacy(touched)) {
    return fresh && !saved ? "complete" : undefined;
  }
  const { resolvePluginWebFetchProvidersAsync, inspectHistoricalFetchRegistrations } =
    await import("../../../plugins/web-fetch-providers.runtime.js");
  const entries = await resolvePluginWebFetchProvidersAsync({ config, env });
  if (saved && entries.some((e) => e.id === saved)) {
    return undefined;
  }
  const advise = (reason: string, ids = entries.map((e) => e.id)) => {
    const choices =
      ids
        .toSorted()
        .map((id) => "openclaw config set tools.web.fetch.provider " + quoteCliArg(id))
        .join(" or ") ||
      "openclaw infer web providers, then openclaw config set tools.web.fetch.provider <id>";
    const preference = saved
      ? `Your saved fetch provider ${JSON.stringify(saved)} is unavailable; restore its plugin or explicitly select another. `
      : "";
    return {
      warning: `${preference}${reason}. Your fetch selection was not changed. To retain a fallback, run ${choices}. To record no plugin fallback, run openclaw config unset tools.web.fetch.provider.`,
    };
  };
  if (collision) {
    return advise(
      `The earlier writer and this build report the same version (${VERSION}); OpenClaw cannot verify which fetch fallback was used`,
    );
  }
  const { ordered, unverified } = await inspectHistoricalFetchRegistrations(
    entries,
    env,
    oldWriter ? state : null,
  );
  if (unverified.length) {
    return advise(
      "OpenClaw cannot verify the previous fetch registration of " +
        unverified.map((e) => JSON.stringify(e.id)).join(", "),
    );
  }
  const retry = Boolean(state) && !oldWriter;
  const chooseLater = () =>
    advise(
      "The state writer has advanced and the previous fetch fallback is not recorded. A key available now does not prove it was available before the upgrade",
    );
  const cache: SecretRefResolveCache = {};
  let pending: Advisory | undefined;
  for (const entry of ordered) {
    const input = credential(entry, config, env, authored, retry);
    if (input === undefined) {
      continue;
    }
    if (input === null) {
      pending ??= advise("OpenClaw cannot verify the credential source for " + entry.id);
      continue;
    }
    if (typeof input === "object") {
      if (input.source === "exec") {
        return advise(
          `The legacy fetch provider ${entry.id} uses an executable credential. OpenClaw did not run it. To use it, set tools.web.fetch.provider to ${JSON.stringify(entry.id)} in the authoritative config`,
          [entry.id],
        );
      }
      const { resolveSecretRefValuesSettledByProvider } =
        await import("../../../secrets/resolve.js");
      const { resolved } = await resolveSecretRefValuesSettledByProvider([input], {
        config,
        env,
        cache,
      });
      if (!normalizeOptionalSecretInput(resolved.get(secretRefKey(input)))) {
        if (!pending?.retry) {
          pending = {
            ...advise(
              `The legacy fetch provider ${entry.id} has a configured credential that could not be verified. Restore its configured secret source and run openclaw doctor --fix to retry`,
              [entry.id],
            ),
            ...(input.source === "file"
              ? { retry: { lastTouchedVersionOverride: isLegacy(touched) ? touched : undefined } }
              : {}),
          };
        }
        continue;
      }
    }
    if (retry && (input === "ambient" || (typeof input === "object" && input.source === "env"))) {
      return chooseLater();
    }
    if (saved) {
      return advise(
        `Earlier releases could fall back to ${entry.id}; to use it, set tools.web.fetch.provider to ${JSON.stringify(entry.id)} in the authoritative config`,
        [entry.id],
      );
    }
    return { pin: entry.id };
  }
  if (pending) {
    return pending;
  }
  if (retry) {
    return chooseLater();
  }
  return entries.length && !saved ? "complete" : undefined;
}

export function describeLegacyWebFetchSourceEdit(id: string) {
  return `The fetch fallback cannot be saved automatically. In the authoritative config, set tools.web.fetch.provider to ${JSON.stringify(id)} to preserve it. Without that selection, web fetch will not use the plugin.`;
}

export async function webFetchRepairRefusal(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  writer?: string | null,
  parsed?: unknown,
  path?: string,
) {
  const plan = await planFetchRepair(config, env, writer, false, parsed);
  if (!plan || plan === "complete") {
    return undefined;
  }
  if ("warning" in plan) {
    return plan.warning;
  }
  if (
    !path ||
    containsConfigIncludeDirective(parsed) ||
    resolveIsConfigReadOnly(env) ||
    configRepairMountRefusal(path)
  ) {
    return describeLegacyWebFetchSourceEdit(plan.pin);
  }
  return undefined;
}

export async function preserveLegacyWebFetchProvider(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  writer?: string | null,
  fresh = false,
  authored?: unknown,
): Promise<{
  config: OpenClawConfig;
  changes: string[];
  warnings?: string[];
  retry?: Advisory["retry"];
}> {
  const plan = await planFetchRepair(config, env, writer, fresh, authored);
  if (!plan) {
    return { config, changes: [] };
  }
  if (plan !== "complete" && "warning" in plan) {
    const { warning, ...writeOptions } = plan;
    return { config, changes: [], warnings: [warning], ...writeOptions };
  }
  const completed = completeWebFetchProviderMigration(config);
  if (plan === "complete") {
    return {
      config: completed,
      changes: [
        "Recorded that no previous web fetch fallback needs migration. No provider was selected.",
      ],
    };
  }
  const provider = plan.pin,
    web = config.tools?.web;
  return {
    config: {
      ...completed,
      tools: { ...config.tools, web: { ...web, fetch: { ...web?.fetch, provider } } },
    },
    changes: [
      `Set tools.web.fetch.provider to ${provider}. Earlier releases selected it automatically from the available keys. To change it, run openclaw config set tools.web.fetch.provider <id>; to clear it, run openclaw config unset tools.web.fetch.provider.`,
    ],
  };
}
