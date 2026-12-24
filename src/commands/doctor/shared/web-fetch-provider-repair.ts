import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { formatCliCommand } from "../../../cli/command-format.js";
import { quoteCliArg } from "../../../cli/quote-cli-arg.js";
import { AUTO_MANAGED_CONFIG_META_PATHS } from "../../../config/io.meta.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../../../config/types.openclaw.js";
import { coerceSecretRef, isLegacySecretRefEnvMarker } from "../../../config/types.secrets.js";
import { compareOpenClawVersions } from "../../../config/version.js";
import {
  completeWebFetchProviderMigration,
  isVerifiedFreshFetchSource,
} from "../../../config/web-fetch-upgrade-routing.js";
import type {
  PluginWebFetchProviderEntry,
  PluginWebSearchProviderEntry,
} from "../../../plugins/web-provider-types.js";
import { normalizeOptionalSecretInput } from "../../../utils/normalize-secret-input.js";
import { VERSION } from "../../../version.js";
import { readWebProviderEnvValue } from "../../../web/provider-runtime-shared.js";
import type { LegacyConfigUpdatePlan } from "../legacy-config-repair.js";
import { classifyConfigPathMigrationOwnership } from "./include-migration-ownership.js";

type Decision = { warning: string; advisoryOnly: boolean } | "complete" | undefined;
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

function activeSource(
  entry: PluginWebFetchProviderEntry,
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  sharedSearch: readonly PluginWebSearchProviderEntry[],
) {
  const classify = (value: unknown, path: string) => {
    if (sharedSearch.some((search) => search.credentialPath === path)) {
      return undefined;
    }
    const ref = coerceSecretRef(value, config.secrets?.defaults);
    return (
      ref?.source ??
      (normalizeOptionalSecretInput(value) || isLegacySecretRefEnvMarker(value)
        ? "configured"
        : undefined)
    );
  };
  const direct = classify(
    entry.getConfiguredCredentialValue?.(config) ??
      entry.getCredentialValue(config.tools?.web?.fetch),
    entry.credentialPath,
  );
  if (direct) {
    return direct;
  }
  if (
    readWebProviderEnvValue(
      entry.envVars.filter((name) => !sharedSearch.some((search) => search.envVars.includes(name))),
      env,
    )
  ) {
    return "env";
  }
  const fallback = entry.getConfiguredCredentialFallback?.(config);
  return fallback ? classify(fallback.value, fallback.path) : undefined;
}

async function planFetchRepair(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  writer: string | null | undefined,
  {
    fresh = false,
    managedPreflight = false,
    retainedWithoutConfig = false,
  }: { fresh?: boolean; managedPreflight?: boolean; retainedWithoutConfig?: boolean } = {},
): Promise<Decision> {
  const fetch = config.tools?.web?.fetch;
  const saved = normalizeLowercaseStringOrEmpty(fetch?.provider);
  const completed = config.meta?.migrations?.webFetchProvider === true;
  const disabled = config.plugins?.enabled === false || fetch?.enabled === false;
  if ((completed && !saved) || (disabled && !fresh)) {
    return undefined;
  }
  const touched = config.meta?.lastTouchedVersion ?? config.wizard?.lastRunVersion;
  if (touched && !isLegacy(touched) && (compareOpenClawVersions(touched, VERSION) ?? 1) > 0) {
    return undefined;
  }
  const state =
    writer === undefined && !completed
      ? ((await (
          await import("../../../state/existing-state-writer.js")
        ).readExistingStateWriterVersion(env)) ?? null)
      : (writer ?? null);
  const collision =
    isLegacy(VERSION) &&
    (!touched || touched === VERSION) &&
    (state === VERSION || (!state && touched === VERSION));
  const oldWriter = state !== VERSION && isLegacy(state);
  const historical = oldWriter || isLegacy(touched);
  if (!collision && !historical && !saved && !retainedWithoutConfig) {
    return fresh ? "complete" : undefined;
  }
  if (disabled) {
    return undefined;
  }
  const { resolvePluginWebFetchProvidersAsync } =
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
  if (completed) {
    return {
      ...advise("Built-in fetch stays available without the saved plugin"),
      advisoryOnly: false,
    };
  }
  const { readHistoricalWebFetchRegistrations } =
    await import("../../../plugins/installed-web-fetch-history.js");
  const previous = await readHistoricalWebFetchRegistrations(
    entries,
    env,
    oldWriter ? state : null,
  );
  const reason = collision
    ? `The earlier writer and this build report the same version (${VERSION}); OpenClaw cannot verify which fetch fallback was used`
    : !historical || (state && !oldWriter)
      ? "The state writer has advanced or the previous fetch route was not recorded. OpenClaw cannot verify that a credential configured now was used before the upgrade"
      : "OpenClaw cannot verify which fetch provider was used before the upgrade";
  let source: ReturnType<typeof activeSource>;
  let current: string | undefined;
  if (managedPreflight && !saved) {
    const owners = entries
      .filter((e) => previous.searchOnly.has(e.id) && !previous.fetch.has(e.id))
      .map((e) => e.pluginId);
    const search = owners.length
      ? await (
          await import("../../../plugins/web-search-providers.runtime.js")
        ).resolvePluginWebSearchProvidersAsync({ config, env, onlyPluginIds: [...new Set(owners)] })
      : [];
    for (const entry of entries) {
      source = activeSource(
        entry,
        config,
        env,
        previous.fetch.has(entry.id)
          ? []
          : search.filter(
              (s) =>
                s.pluginId === entry.pluginId && previous.searchOnly.get(entry.id)?.includes(s.id),
            ),
      );
      if (source) {
        current = entry.id;
        break;
      }
    }
  }
  const missing = previous.unavailable.size
    ? `. Previously registered but unavailable: ${[...previous.unavailable]
        .toSorted()
        .map((id) => JSON.stringify(id))
        .join(", ")}`
    : "";
  const secret =
    source === "exec"
      ? `. The executable credential for ${current} was not run`
      : source === "file"
        ? `. The file credential for ${current} does not prove a previous selection`
        : "";
  return {
    ...advise(
      reason +
        missing +
        secret +
        ". Built-in fetch stays available; hosted fetch stays off until you record a choice in the authoritative config",
    ),
    advisoryOnly: managedPreflight && !saved && !current,
  };
}

export async function webFetchRepairRefusal(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  writer?: string | null,
  onNotice?: (message: string) => void,
  retainedWithoutConfig = false,
) {
  const plan = await planFetchRepair(config, env, writer, {
    managedPreflight: Boolean(onNotice),
    retainedWithoutConfig,
  });
  if (!plan || plan === "complete") {
    return undefined;
  }
  if (plan.advisoryOnly) {
    onNotice?.(`${plan.warning} After updating: ${fetchOptOutHelp(config, env)}`);
    return undefined;
  }
  return `${plan.warning} ${fetchOptOutHelp(config, env, Boolean(onNotice))}`;
}

export async function preserveLegacyWebFetchProvider(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  writer?: string | null,
  fresh = false,
): Promise<{ config: OpenClawConfig; changes: string[]; warnings?: string[] }> {
  const plan = await planFetchRepair(config, env, writer, { fresh });
  if (!plan) {
    return { config, changes: [] };
  }
  if (plan === "complete") {
    return {
      config: completeWebFetchProviderMigration(config),
      changes: [
        "Recorded that no previous web fetch fallback needs migration. No provider was selected.",
      ],
    };
  }
  return { config, changes: [], warnings: [`${plan.warning} ${fetchOptOutHelp(config, env)}`] };
}

export async function planFreshIncludedWebFetchCompletion(
  snapshot: ConfigFileSnapshot,
  env: NodeJS.ProcessEnv,
  state: {
    stateAppVersion?: string;
    targets: readonly unknown[];
    legacySources?: boolean;
    hasExistingDatabase?: boolean;
  },
  identity: LegacyConfigUpdatePlan["includeIdentity"],
): Promise<LegacyConfigUpdatePlan | undefined> {
  if (
    !isVerifiedFreshFetchSource(snapshot, state) ||
    !snapshot.includeProvenance?.length ||
    AUTO_MANAGED_CONFIG_META_PATHS.some(
      (configPath) =>
        classifyConfigPathMigrationOwnership({ snapshot, configPath }).kind !== "direct",
    )
  ) {
    return undefined;
  }
  try {
    const file = await stat(snapshot.path);
    if (!file.isFile() || (file.mode & 0o222) === 0) {
      return undefined;
    }
    await access(snapshot.path, fsConstants.W_OK);
  } catch {
    return undefined;
  }
  const result = await preserveLegacyWebFetchProvider(
    snapshot.sourceConfig,
    env,
    state.stateAppVersion ?? null,
    true,
  );
  return result.changes.length
    ? {
        snapshot,
        config: result.config,
        nextConfig: result.config,
        changes: result.changes,
        includeIdentity: {
          includeFileHashesForWrite: identity.includeFileHashesForWrite,
          includeFileTargetsForWrite: identity.includeFileTargetsForWrite,
        },
      }
    : undefined;
}
