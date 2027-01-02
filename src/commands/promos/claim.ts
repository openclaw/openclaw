import { sanitizeTerminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { hasAvailableAuthForProvider } from "../../agents/model-auth.js";
import { formatCliCommand } from "../../cli/command-format.js";
import { promptYesNo } from "../../cli/prompt.js";
import { readConfigFileSnapshotForWrite, replaceConfigFile } from "../../config/config.js";
import { formatConfigIssueLines } from "../../config/issue-format.js";
import { resolveAgentModelPrimaryValue } from "../../config/model-input.js";
import type { AgentModelEntryConfig } from "../../config/types.agent-defaults.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { ClawHubRequestError } from "../../infra/clawhub-client.js";
import { fetchClawHubPromotion, type ClawHubPromotion } from "../../infra/clawhub-promotions.js";
import { enablePluginWithCapabilityConsent } from "../../plugins/enable.js";
import { loadManifestMetadataSnapshot } from "../../plugins/manifest-contract-eligibility.js";
import { applyAuthChoiceLoadedPluginProvider } from "../../plugins/provider-auth-choice.js";
import { resolveManifestProviderAuthChoice } from "../../plugins/provider-auth-choices.js";
import { resolveProviderInstallCatalogEntry } from "../../plugins/provider-install-catalog.js";
import { type RuntimeEnv, writeRuntimeJson } from "../../runtime.js";
import { createClackPrompter } from "../../wizard/clack-prompter.js";
import { createPluginCapabilityConsentPrompter } from "../../wizard/plugin-capability-consent.js";
import { normalizeAlias } from "../models/alias-name.js";
import {
  applyDefaultModelPrimaryUpdate,
  updateConfig,
  upsertCanonicalModelConfigEntry,
} from "../models/shared.js";
import { createNonInteractiveLoggingPrompter } from "../non-interactive-prompter.js";
import { repairModelSelectionRuntimePlugins } from "../runtime-plugin-install.js";

type PromosClaimOptions = {
  apiKey?: string;
  setDefault?: boolean;
  json?: boolean;
};

function resolvePromotionModelTarget(promotion: ClawHubPromotion, modelRef: string) {
  const provider = promotion.provider ?? "";
  const prefix = `${provider}/`;
  if (!modelRef.startsWith(prefix) || modelRef.length <= prefix.length) {
    throw new Error(
      `Promotion "${promotion.slug}" lists model "${modelRef}" outside its provider "${provider}"; refusing to configure it.`,
    );
  }
  return { provider, model: modelRef.slice(prefix.length) };
}

async function fetchLivePromotion(slug: string): Promise<ClawHubPromotion> {
  try {
    return await fetchClawHubPromotion({ slug });
  } catch (error) {
    if (error instanceof ClawHubRequestError && error.status === 404) {
      throw new Error(
        `Promotion "${slug}" was not found or is not live. See ${formatCliCommand("openclaw promos list")}.`,
        { cause: error },
      );
    }
    throw error;
  }
}

function requireLiveWindow(promotion: ClawHubPromotion) {
  const now = Date.now();
  if (now > promotion.endsAt) {
    throw new Error(
      `Promotion "${promotion.slug}" ended on ${new Date(promotion.endsAt).toLocaleDateString()}.`,
    );
  }
  if (now < promotion.startsAt || !promotion.active) {
    throw new Error(`Promotion "${promotion.slug}" is not live yet.`);
  }
}

function promotionClaimContract(promotion: ClawHubPromotion): string {
  return JSON.stringify({
    slug: promotion.slug,
    startsAt: promotion.startsAt,
    endsAt: promotion.endsAt,
    provider: promotion.provider ?? null,
    authChoiceId: promotion.authChoiceId ?? null,
    pluginNames: [...(promotion.pluginNames ?? [])].toSorted(),
    models: promotion.models.map((model) => ({
      modelRef: model.modelRef,
      alias: model.alias ?? null,
      suggestedDefault: Boolean(model.suggestedDefault),
    })),
  });
}

function resolveAuthChoice(promotion: ClawHubPromotion, provider: string, cfg: OpenClawConfig) {
  const authChoiceId = promotion.authChoiceId?.trim();
  if (!authChoiceId) {
    return undefined;
  }
  const manifestEntry = resolveManifestProviderAuthChoice(authChoiceId, {
    config: cfg,
    includeUntrustedWorkspacePlugins: false,
  });
  const catalogEntry = manifestEntry
    ? undefined
    : resolveProviderInstallCatalogEntry(authChoiceId, {
        config: cfg,
        includeUntrustedWorkspacePlugins: false,
      });
  const entry = manifestEntry ?? catalogEntry;
  if (!entry) {
    throw new Error(
      `Promotion "${promotion.slug}" requires auth choice "${authChoiceId}", which this OpenClaw version does not know. Update OpenClaw and retry.`,
    );
  }
  if (entry.providerId !== provider) {
    throw new Error(
      `Promotion "${promotion.slug}" declares provider "${provider}" but its auth choice belongs to "${entry.providerId}"; refusing to configure it.`,
    );
  }
  let packageNames: string[] = [];
  if (manifestEntry) {
    const pluginId = manifestEntry.pluginId;
    const snapshot = loadManifestMetadataSnapshot({ config: cfg });
    packageNames = [
      ...new Set(
        snapshot.manifestRegistry.plugins
          .filter((plugin) => plugin.id === pluginId)
          .map((plugin) => plugin.packageName?.trim())
          .filter((name): name is string => Boolean(name)),
      ),
    ];
  } else if (catalogEntry) {
    const npmPackage =
      catalogEntry.installSource?.npm?.expectedPackageName ??
      catalogEntry.installSource?.npm?.packageName;
    packageNames = [
      ...new Set(
        [npmPackage, catalogEntry.installSource?.clawhub?.packageName].filter(
          (name): name is string => Boolean(name),
        ),
      ),
    ];
  }
  return {
    entry,
    installed: Boolean(manifestEntry),
    packageNames,
  };
}

async function readValidConfigWriteSnapshot() {
  const prepared = await readConfigFileSnapshotForWrite();
  const { snapshot } = prepared;
  if (!snapshot.valid) {
    const issues = formatConfigIssueLines(snapshot.issues, "-").join("\n");
    throw new Error(`Invalid config at ${snapshot.path}\n${issues}`);
  }
  return prepared;
}

async function ensureProviderAuth(params: {
  promotion: ClawHubPromotion;
  provider: string;
  authChoice: ReturnType<typeof resolveAuthChoice> | undefined;
  prepared: Awaited<ReturnType<typeof readValidConfigWriteSnapshot>>;
  opts: PromosClaimOptions;
  runtime: RuntimeEnv;
}): Promise<void> {
  const { promotion, provider, authChoice, prepared, opts, runtime } = params;
  const { snapshot, writeOptions } = prepared;
  const catalogEntry = authChoice?.entry;
  const runtimeConfig = snapshot.runtimeConfig ?? snapshot.config;
  const apiKey = opts.apiKey?.trim();
  const reuseAllowed = !apiKey && (authChoice?.installed ?? true);
  if (reuseAllowed && (await hasAvailableAuthForProvider({ provider, cfg: runtimeConfig }))) {
    if (!opts.json) {
      runtime.log(`Using your existing ${provider} credentials.`);
    }
    return;
  }
  if (!catalogEntry) {
    throw new Error(
      `No credentials configured for provider "${provider}". Add one with ${formatCliCommand("openclaw models auth add")} and retry.`,
    );
  }
  if (promotion.signupUrl) {
    const output = opts.json ? runtime.error : runtime.log;
    output?.(`Get a free key for this promotion: ${sanitizeTerminalText(promotion.signupUrl)}`);
  }
  if (opts.json && !apiKey) {
    throw new Error(
      catalogEntry.optionKey
        ? "Provider credentials are not configured. Rerun with --json --api-key <key>, or set the provider's API key variable."
        : `Auth choice "${catalogEntry.choiceId}" needs an interactive sign-in. Run ${formatCliCommand(`openclaw promos claim ${promotion.slug}`)} without --json to sign in, then retry with --json.`,
    );
  }
  if (apiKey && !catalogEntry.optionKey) {
    throw new Error(
      `Auth choice "${catalogEntry.choiceId}" does not accept --api-key; run without it to authenticate interactively.`,
    );
  }
  // JSON mode keeps stdout for the single result document; diagnostics go to stderr.
  const stderrRuntime: RuntimeEnv = { ...runtime, log: (...args) => runtime.error(...args) };
  const applied = await applyAuthChoiceLoadedPluginProvider({
    authChoice: catalogEntry.choiceId,
    config: structuredClone(snapshot.sourceConfig ?? snapshot.config),
    prompter: opts.json
      ? createNonInteractiveLoggingPrompter(
          stderrRuntime,
          (message) =>
            `Provider setup needs interactive input (${message}); run without --json to continue.`,
        )
      : createClackPrompter(),
    runtime: opts.json ? stderrRuntime : runtime,
    setDefaultModel: false,
    opts: apiKey && catalogEntry.optionKey ? { [catalogEntry.optionKey]: apiKey } : undefined,
  });
  if (
    !applied ||
    applied.retrySelection ||
    !(await hasAvailableAuthForProvider({ provider, cfg: applied.config }))
  ) {
    throw new Error(`Authentication for "${provider}" was not completed; nothing was changed.`);
  }
  await replaceConfigFile({ sourceConfig: applied.config, baseHash: snapshot.hash, writeOptions });
}

export async function promosClaimCommand(
  slugRaw: string,
  opts: PromosClaimOptions,
  runtime: RuntimeEnv,
) {
  const slug = slugRaw.trim().toLowerCase();
  if (!slug) {
    throw new Error("Promotion slug required.");
  }
  let promotion = await fetchLivePromotion(slug);
  requireLiveWindow(promotion);

  const provider = promotion.provider?.trim();
  if (!provider) {
    throw new Error(
      `Promotion "${slug}" does not declare a provider; it cannot be claimed from the CLI.`,
    );
  }
  for (const model of promotion.models) {
    resolvePromotionModelTarget(promotion, model.modelRef);
  }
  const prepared = await readValidConfigWriteSnapshot();
  const { snapshot } = prepared;
  const authChoice = resolveAuthChoice(
    promotion,
    provider,
    snapshot.runtimeConfig ?? snapshot.config,
  );
  const knownPackages = new Set(authChoice?.packageNames ?? []);
  const unsupported = promotion.pluginNames?.find((name) => !knownPackages.has(name));
  if (unsupported !== undefined) {
    const authChoiceLabel = authChoice
      ? `auth choice "${authChoice.entry.choiceId}"`
      : "a missing auth choice";
    throw new Error(
      `Promotion "${promotion.slug}" requires plugin package "${unsupported}", but ${authChoiceLabel} does not provide it in this OpenClaw version. Update OpenClaw and retry.`,
    );
  }

  await ensureProviderAuth({ promotion, provider, authChoice, prepared, opts, runtime });

  const suggested = promotion.models.find((model) => model.suggestedDefault) ?? promotion.models[0];
  let makeDefault = Boolean(opts.setDefault && suggested);
  if (!opts.json && !makeDefault && suggested && process.stdin.isTTY) {
    makeDefault = await promptYesNo(`Set ${suggested.modelRef} as your default model?`, false);
  }

  const revalidatedPromotion = await fetchLivePromotion(slug);
  requireLiveWindow(revalidatedPromotion);
  if (promotionClaimContract(promotion) !== promotionClaimContract(revalidatedPromotion)) {
    throw new Error(
      `Promotion "${promotion.slug}" changed while the claim was in progress; no promotional models were added. Any provider credentials you just configured were kept. Run ${formatCliCommand("openclaw promos list")} and retry.`,
    );
  }
  promotion = revalidatedPromotion;

  const registered: string[] = [];
  const skippedAliases: string[] = [];
  const invalidAliases: string[] = [];
  const updated = await updateConfig(async (cfg, context) => {
    let base = cfg;
    if (authChoice) {
      const enabled = await enablePluginWithCapabilityConsent(base, authChoice.entry.pluginId, {
        onCapabilityConsent:
          process.stdin.isTTY && !opts.json
            ? createPluginCapabilityConsentPrompter(createClackPrompter())
            : undefined,
      });
      if (!enabled.enabled) {
        throw new Error(
          `The "${authChoice.entry.pluginId}" plugin is blocked by your plugin policy (${enabled.reason ?? "disabled"}); cannot claim this promotion.`,
        );
      }
      base = enabled.config;
    }
    const models: Record<string, AgentModelEntryConfig> = {
      ...base.agents?.defaults?.models,
    };
    for (const model of promotion.models) {
      const target = resolvePromotionModelTarget(promotion, model.modelRef);
      const key = upsertCanonicalModelConfigEntry(models, target);
      let alias: string | undefined;
      try {
        alias = model.alias ? normalizeAlias(model.alias) : undefined;
      } catch {
        invalidAliases.push(model.alias ?? "");
      }
      if (alias && !models[key]?.alias) {
        const lowered = alias.toLowerCase();
        if (Object.values(models).some((entry) => entry.alias?.toLowerCase() === lowered)) {
          skippedAliases.push(alias);
        } else {
          models[key] = { ...models[key], alias };
        }
      }
      registered.push(key);
    }
    let next: OpenClawConfig = {
      ...base,
      agents: {
        ...base.agents,
        defaults: {
          ...base.agents?.defaults,
          models,
        },
      },
    };
    if (makeDefault && suggested) {
      next = applyDefaultModelPrimaryUpdate({
        cfg: next,
        resolveCfg: context.runtimeConfig,
        modelRaw: suggested.modelRef,
        field: "model",
      });
    }
    return next;
  });

  if (makeDefault && suggested) {
    const warnings = await repairModelSelectionRuntimePlugins({
      cfg: updated,
      model: suggested.modelRef,
    });
    for (const warning of warnings) {
      runtime.error?.(warning);
    }
  }

  if (opts.json) {
    writeRuntimeJson(runtime, {
      ok: true,
      slug: promotion.slug,
      provider,
      models: registered,
      ...(skippedAliases.length ? { skippedAliases } : {}),
      ...(invalidAliases.length ? { invalidAliases } : {}),
      ...(makeDefault && suggested
        ? {
            defaultModel:
              resolveAgentModelPrimaryValue(updated.agents?.defaults?.model) ?? suggested.modelRef,
          }
        : {}),
    });
  } else {
    runtime.log(`Claimed "${sanitizeTerminalText(promotion.title)}".`);
    for (const key of registered) {
      runtime.log(`  Added model: ${sanitizeTerminalText(key)}`);
    }
    for (const alias of skippedAliases) {
      runtime.log(
        `  Alias "${sanitizeTerminalText(alias)}" is already in use; kept your existing alias.`,
      );
    }
    for (const alias of invalidAliases) {
      runtime.log(
        `  Alias "${sanitizeTerminalText(alias)}" is not a valid model alias; skipped it.`,
      );
    }
    if (makeDefault && suggested) {
      runtime.log(`  Default model set to ${sanitizeTerminalText(suggested.modelRef)}.`);
      runtime.log(
        `  Revert anytime with ${formatCliCommand("openclaw models set <previous-model>")}.`,
      );
    } else if (suggested) {
      runtime.log(
        `  Try it: ${formatCliCommand(`openclaw models set ${suggested.modelRef}`)} (promotion ends ${new Date(promotion.endsAt).toLocaleDateString()}).`,
      );
    }
  }
}
