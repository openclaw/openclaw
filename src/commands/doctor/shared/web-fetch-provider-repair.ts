import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { formatCliCommand } from "../../../cli/command-format.js";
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

type Advisory = {
  warning: string;
  advisoryOnly?: boolean;
  retry?: { lastTouchedVersionOverride?: string };
};
type Decision = { pin: string } | Advisory | "complete" | undefined;
const LAST_CREDENTIAL_ORDERED_FETCH_RELEASE = "2026.12.19";
const isLegacy = (version: string | null | undefined) =>
  (compareOpenClawVersions(version, LAST_CREDENTIAL_ORDERED_FETCH_RELEASE) ?? 1) <= 0;

function fetchOptOutHelp(config: OpenClawConfig, env: NodeJS.ProcessEnv, beforeUpdate = false) {
  const record = formatCliCommand("openclaw config unset tools.web.fetch.provider", env);
  if (!beforeUpdate) {
    return `To record no plugin fallback and allow the normal hosted-tool policy, run ${record}.`;
  }
  const pause = formatCliCommand("openclaw config set tools.web.fetch.enabled false", env);
  const restore = formatCliCommand(
    config.tools?.web?.fetch?.enabled === true
      ? "openclaw config set tools.web.fetch.enabled true"
      : "openclaw config unset tools.web.fetch.enabled",
    env,
  );
  return `To update without a plugin fallback, use the installed CLI to run ${pause}. This temporarily disables web fetch, not the Gateway. Retry the update. After it succeeds, use the updated CLI to run ${record}. Only after that succeeds, restore the original fetch setting with ${restore}. For an externally managed config, apply these steps in its writable deployment source, not the read-only live file.`;
}

function credential(
  entry: PluginWebFetchProviderEntry,
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): true | SecretRef | null | undefined {
  const defaults = config.secrets?.defaults;
  const legacyPath = `tools.web.fetch.${entry.id}.apiKey`;
  let value =
    entry.getConfiguredCredentialValue?.(config) ??
    entry.getCredentialValue(config.tools?.web?.fetch);
  let paths = [entry.credentialPath, legacyPath];
  if (!coerceSecretRef(value, defaults) && !normalizeOptionalSecretInput(value)) {
    if (readWebProviderEnvValue(entry.envVars, env)) {
      return true;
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
    return normalizeOptionalSecretInput(value) ? true : undefined;
  }
  if (ref.source === "env" && !entry.envVars.includes(ref.id)) {
    return null;
  }
  return owned.some((path) => {
    const stored = coerceSecretRef(readObjectPath(config, path, "canonical"), defaults);
    return stored && secretRefKey(stored) === secretRefKey(ref);
  })
    ? ref
    : null;
}

async function planFetchRepair(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  writer: string | null | undefined,
  fresh = false,
  managedPreflight = false,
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
  const historical = oldWriter || isLegacy(touched);
  if (!collision && !historical && (fresh || !saved)) {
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
      warning: `${preference}${reason}. Your fetch selection was not changed. To retain a fallback, run ${choices}.`,
    };
  };
  const { readHistoricalWebFetchRegistrations } =
    await import("../../../plugins/installed-web-fetch-history.js");
  const history = await readHistoricalWebFetchRegistrations(entries, env, oldWriter ? state : null);
  const uncertain = (reason: string): Advisory => ({
    ...advise(
      reason + ". Built-in fetch stays available; hosted fetch stays off until you record a choice",
    ),
    advisoryOnly:
      managedPreflight &&
      !saved &&
      !entries.some(
        (e) => history?.get(e.id) !== "introduced" && credential(e, config, env) !== undefined,
      ),
  });
  if (collision) {
    return uncertain(
      `The earlier writer and this build report the same version (${VERSION}); OpenClaw cannot verify which fetch fallback was used`,
    );
  }
  if (!historical || (state && !oldWriter)) {
    return uncertain(
      "The state writer has advanced or the previous fetch route was not recorded. OpenClaw cannot verify that a credential configured now was used before the upgrade",
    );
  }
  const inspected = inspectHistoricalFetchRegistrations(entries, history, (entry) =>
    credential(entry, config, env),
  );
  if (!inspected) {
    return uncertain("OpenClaw could not verify the previous fetch provider inventory");
  }
  const { ordered, unverified } = inspected;
  if (unverified.length) {
    return uncertain(
      "OpenClaw cannot verify the previous fetch registration or order of " +
        unverified.map((id) => JSON.stringify(id)).join(", "),
    );
  }
  const cache: SecretRefResolveCache = {};
  for (const { entry, input } of ordered) {
    if (input === null) {
      return advise("OpenClaw cannot verify the credential source for " + entry.id);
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
        return {
          ...advise(
            `The legacy fetch provider ${entry.id} has a configured credential that could not be verified. Restore its configured secret source and run openclaw doctor --fix to retry`,
            [entry.id],
          ),
          ...(input.source === "file"
            ? { retry: { lastTouchedVersionOverride: isLegacy(touched) ? touched : undefined } }
            : {}),
        };
      }
    }
    if (saved) {
      return advise(
        `Earlier releases could fall back to ${entry.id}; to use it, set tools.web.fetch.provider to ${JSON.stringify(entry.id)} in the authoritative config`,
        [entry.id],
      );
    }
    return { pin: entry.id };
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
  onNotice?: (message: string) => void,
) {
  const plan = await planFetchRepair(config, env, writer, false, Boolean(path));
  if (!plan || plan === "complete") {
    return undefined;
  }
  if ("warning" in plan) {
    if (plan.advisoryOnly) {
      onNotice?.(`${plan.warning} After updating: ${fetchOptOutHelp(config, env)}`);
      return undefined;
    }
    return `${plan.warning} ${fetchOptOutHelp(config, env, Boolean(path))}`;
  }
  if (
    !path ||
    containsConfigIncludeDirective(parsed) ||
    resolveIsConfigReadOnly(env) ||
    configRepairMountRefusal(path)
  ) {
    const edit = describeLegacyWebFetchSourceEdit(plan.pin);
    return path ? `${edit} ${fetchOptOutHelp(config, env, true)}` : edit;
  }
  return undefined;
}

export async function preserveLegacyWebFetchProvider(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  writer?: string | null,
  fresh = false,
): Promise<{
  config: OpenClawConfig;
  changes: string[];
  warnings?: string[];
  retry?: Advisory["retry"];
}> {
  const plan = await planFetchRepair(config, env, writer, fresh);
  if (!plan) {
    return { config, changes: [] };
  }
  if (plan !== "complete" && "warning" in plan) {
    const { warning, retry } = plan;
    return {
      config,
      changes: [],
      warnings: [`${warning} ${fetchOptOutHelp(config, env)}`],
      ...(retry ? { retry } : {}),
    };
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
