import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { resolveAgentEffectiveModelPrimary } from "../agents/agent-scope.js";
import type { PreparedAuthChoiceResult } from "../commands/auth-choice.apply.types.js";
import {
  applyOnboardingPrimaryModel,
  applyOnboardingUtilityModel,
  prepareAgentModelDefaults,
  projectAgentModelDefaults,
  resolveOnboardingSetupTarget,
} from "../commands/onboard-agent-target.js";
import type { AuthChoice, OnboardOptions } from "../commands/onboard-types.js";
import { ConfigMutationConflictError } from "../config/mutation-conflict.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { RuntimeEnv } from "../runtime.js";
import { t } from "./i18n/index.js";
import {
  runWizardStepWithBackFromFirstPrompt,
  runWizardWithPromptNavigationScope,
} from "./navigation-prompter.js";
import { WizardCancelledError, type WizardPrompter } from "./prompts.js";
import { readSetupConfigAuthority } from "./setup.shared.js";

export type SetupModelAuthCandidate = {
  config: OpenClawConfig;
  authProfiles: PreparedAuthChoiceResult["authProfiles"];
  persistAuthProfiles: PreparedAuthChoiceResult["persistAuthProfiles"];
  /** The free start behind this sign-in, saved with it so a later setup keeps its free model. */
  freeStart?: { authChoice: string; pluginId: string };
};

async function resolveExpiredSignInProviderIds(params: {
  config: OpenClawConfig;
  agentId?: string;
  agentDir?: string;
  workspaceDir?: string;
}): Promise<ReadonlySet<string>> {
  const [
    { resolveDefaultModelAuthStatus },
    { ensureAuthProfileStoreWithoutExternalProfilesAsync },
    { prepareOAuthRefreshConfigured },
    { buildAuthHealthSummary },
  ] = await Promise.all([
    import("../commands/auth-choice.model-check.js"),
    import("../agents/auth-profiles/store-runtime.js"),
    import("../agents/auth-profiles/oauth-provider-operations.js"),
    import("../agents/auth-health.js"),
  ]);
  const modelAuth = await resolveDefaultModelAuthStatus(params.config, {
    agentId: params.agentId,
    agentDir: params.agentDir,
  });
  if (modelAuth.status !== "missing") {
    return new Set();
  }
  const provider = normalizeProviderId(modelAuth.provider);
  const store = await ensureAuthProfileStoreWithoutExternalProfilesAsync(params.agentDir, {
    allowKeychainPrompt: false,
  });
  const health = buildAuthHealthSummary({
    store,
    cfg: params.config,
    providers: [provider],
    oauthRefreshConfigured: await prepareOAuthRefreshConfigured(
      Object.entries(store.profiles).filter(
        ([, credential]) => normalizeProviderId(credential.provider) === provider,
      ),
      params.config,
      params.workspaceDir,
    ),
  });
  return new Set(
    health.providers.filter((entry) => entry.status === "expired").map((entry) => entry.provider),
  );
}

async function resolveAuthChoiceModelSelectionPolicy(params: {
  authChoice: string;
  config: OpenClawConfig;
  workspaceDir?: string;
  resolvePreferredProviderForAuthChoice: (typeof import("../plugins/provider-auth-choice-preference.js"))["resolvePreferredProviderForAuthChoice"];
}): Promise<{
  preferredProvider?: string;
  promptWhenAuthChoiceProvided: boolean;
  allowKeepCurrent: boolean;
}> {
  const preferredProvider = await params.resolvePreferredProviderForAuthChoice({
    choice: params.authChoice,
    config: params.config,
    workspaceDir: params.workspaceDir,
  });

  const [{ resolveManifestProviderAuthChoice }, { resolvePluginSetupProviderCore }] =
    await Promise.all([
      import("../plugins/provider-auth-choices.js"),
      import("../plugins/setup-registry.js"),
    ]);
  const manifestChoice = resolveManifestProviderAuthChoice(params.authChoice, {
    config: params.config,
    workspaceDir: params.workspaceDir,
    includeUntrustedWorkspacePlugins: false,
  });
  if (manifestChoice) {
    const setupProvider = resolvePluginSetupProviderCore({
      provider: manifestChoice.providerId,
      config: params.config,
      workspaceDir: params.workspaceDir,
      pluginIds: [manifestChoice.pluginId],
    });
    const setupMethod = setupProvider?.auth.find(
      (method) => normalizeProviderId(method.id) === normalizeProviderId(manifestChoice.methodId),
    );
    const setupPolicy =
      setupMethod?.wizard?.modelSelection ?? setupProvider?.wizard?.setup?.modelSelection;
    return {
      preferredProvider,
      promptWhenAuthChoiceProvided: setupPolicy?.promptWhenAuthChoiceProvided === true,
      allowKeepCurrent: setupPolicy?.allowKeepCurrent ?? true,
    };
  }

  const { resolvePluginProviders, resolveProviderPluginChoice } =
    await import("../plugins/provider-auth-choice.runtime.js");
  const providers = resolvePluginProviders({
    config: params.config,
    workspaceDir: params.workspaceDir,
    mode: "setup",
  });
  const resolvedChoice = resolveProviderPluginChoice({
    providers,
    choice: params.authChoice,
  });
  const matchedProvider =
    resolvedChoice?.provider ??
    (() => {
      const preferredId = preferredProvider?.trim();
      if (!preferredId) {
        return undefined;
      }
      return providers.find((provider) => provider.id.trim() === preferredId);
    })();
  const setupPolicy =
    resolvedChoice?.wizard?.modelSelection ?? matchedProvider?.wizard?.setup?.modelSelection;

  return {
    preferredProvider,
    promptWhenAuthChoiceProvided: setupPolicy?.promptWhenAuthChoiceProvided === true,
    allowKeepCurrent: setupPolicy?.allowKeepCurrent ?? true,
  };
}

export async function runSetupModelAuthStep(params: {
  config: OpenClawConfig;
  stagedCandidate?: SetupModelAuthCandidate;
  opts: OnboardOptions;
  prompter: WizardPrompter;
  runtime: RuntimeEnv;
  agentDir?: string;
  stateDir?: string;
  pendingAgent?: { name: string; workspaceDir: string };
  preserveExistingModelSelection?: boolean;
  assertCurrent?: () => void;
}): Promise<SetupModelAuthCandidate> {
  const { opts, prompter, runtime } = params;
  const env = params.stateDir ? { ...process.env, OPENCLAW_STATE_DIR: params.stateDir } : undefined;
  const assertCurrent =
    params.assertCurrent ??
    (opts.authChoice === "skip" || opts.authChoice === "custom-api-key"
      ? undefined
      : (await readSetupConfigAuthority(env)).assertCurrent);
  let nextConfig = params.stagedCandidate?.config ?? params.config;
  let replacementBaseConfig = params.config;
  let authProfiles: PreparedAuthChoiceResult["authProfiles"] =
    params.stagedCandidate?.authProfiles ?? [];
  let persistAuthProfiles: PreparedAuthChoiceResult["persistAuthProfiles"] =
    params.stagedCandidate?.persistAuthProfiles ?? (async () => {});
  let freeStart = params.stagedCandidate?.freeStart;
  const authChoiceFromPrompt = opts.authChoice === undefined;
  let authChoice: AuthChoice | undefined = opts.authChoice;
  let promptAuthChoiceGrouped:
    | (typeof import("../commands/auth-choice-prompt.js"))["promptAuthChoiceGrouped"]
    | undefined;
  let isKeepCurrentAuthChoice:
    | (typeof import("../commands/auth-choice-prompt.js"))["isKeepCurrentAuthChoice"]
    | undefined;
  let detectedProviderIds: ReadonlySet<string> | undefined;
  let expiredSignInProviderIds: ReadonlySet<string> | undefined;
  let utilityStage: Omit<SetupModelAuthCandidate, "config"> | undefined;
  const target = resolveOnboardingSetupTarget(params.config, params.pendingAgent);
  if (authChoiceFromPrompt) {
    const [
      { promptAuthChoiceGrouped: promptAuthChoice, isKeepCurrentAuthChoice: isKeepCurrentChoice },
      { detectAvailableSetupProviderIds },
    ] = await Promise.all([
      import("../commands/auth-choice-prompt.js"),
      import("../plugins/provider-setup-availability.js"),
    ]);
    promptAuthChoiceGrouped = promptAuthChoice;
    isKeepCurrentAuthChoice = isKeepCurrentChoice;
    [detectedProviderIds, expiredSignInProviderIds] = await Promise.all([
      detectAvailableSetupProviderIds({
        config: nextConfig,
        workspaceDir: target.workspaceDir,
        env,
      }),
      resolveExpiredSignInProviderIds({
        config: nextConfig,
        agentId: target.agentId,
        agentDir: params.agentDir ?? target.agentDir,
        workspaceDir: target.workspaceDir,
      }),
    ]);
  }
  while (true) {
    if (authChoiceFromPrompt) {
      authChoice = await promptAuthChoiceGrouped!({
        prompter,
        includeSkip: true,
        includeFreeStart: true,
        config: nextConfig,
        workspaceDir: target.workspaceDir,
        allowKeepCurrentProvider: true,
        detectedProviderIds,
        expiredSignInProviderIds,
      });
    }
    if (authChoice === undefined) {
      throw new WizardCancelledError(t("wizard.setup.authChoiceRequired"));
    }
    if (isKeepCurrentAuthChoice?.(authChoice)) {
      break;
    }

    if (authChoice === "custom-api-key") {
      const [
        { promptCustomApiConfig },
        { prepareCustomSetupCredentials },
        { persistProviderAuthProfileBatch },
      ] = await Promise.all([
        import("../commands/onboard-custom.js"),
        import("../system-agent/setup-inference-custom.js"),
        import("../plugins/provider-auth-persistence.js"),
      ]);
      const promptCustom = (customPrompter: WizardPrompter) =>
        promptCustomApiConfig({
          prompter: customPrompter,
          runtime,
          config: replacementBaseConfig,
          target,
          secretInputMode: opts.secretInputMode,
          setAsPrimary: !params.preserveExistingModelSelection,
          verification: "deferred",
        });
      const runCustom = params.stagedCandidate
        ? runWizardStepWithBackFromFirstPrompt
        : runWizardWithPromptNavigationScope;
      const outcome = authChoiceFromPrompt
        ? await runCustom(prompter, promptCustom)
        : { status: "completed" as const, value: await promptCustom(prompter) };
      if (outcome.status === "back") {
        continue;
      }
      const custom = prepareCustomSetupCredentials(outcome.value);
      nextConfig = custom.config;
      authProfiles = custom.profiles;
      freeStart = undefined;
      persistAuthProfiles = async (profiles = custom.profiles) => {
        await persistProviderAuthProfileBatch({
          profiles,
          config: custom.config,
          agentDir: params.agentDir ?? target.agentDir,
          stateDir: params.stateDir,
        });
      };
      prompter.disableBackNavigation?.();
      break;
    }

    const previous = { nextConfig, authProfiles, persistAuthProfiles, freeStart };
    nextConfig = replacementBaseConfig;
    authProfiles = [];
    freeStart = undefined;
    persistAuthProfiles = async () => {};

    if (authChoice === "skip") {
      if (authChoiceFromPrompt) {
        const { promptDefaultModel } = await import("../flows/model-picker.js");
        const modelSelection = await promptDefaultModel({
          config: nextConfig,
          prompter,
          allowKeep: true,
          allowSkipUnconfigured: true,
          includeProviderPluginSetups: false,
          loadCatalog: false,
          agentId: target.agentId,
          agentDir: target.agentDir,
          workspaceDir: target.workspaceDir,
          runtime,
        });
        if (modelSelection.config) {
          nextConfig = modelSelection.config;
        }
        if (modelSelection.model) {
          nextConfig = applyOnboardingPrimaryModel(nextConfig, target, modelSelection.model);
        }

        const { warnIfModelConfigLooksOff } =
          await import("../commands/auth-choice.model-check.js");
        await warnIfModelConfigLooksOff(nextConfig, prompter, {
          agentId: target.agentId,
          agentDir: target.agentDir,
        });
      }
      break;
    }

    const [
      { prepareAuthChoice },
      { warnIfModelConfigLooksOff },
      { resolvePreferredProviderForAuthChoice },
      { promptDefaultModel },
      { resolveManifestProviderAuthChoice },
    ] = await Promise.all([
      import("../commands/auth-choice.apply.js"),
      import("../commands/auth-choice.model-check.js"),
      import("../plugins/provider-auth-choice-preference.js"),
      import("../flows/model-picker.js"),
      import("../plugins/provider-auth-choices.js"),
    ]);
    prompter.disableBackNavigation?.();
    const agentScopedModels = nextConfig.agents?.ownership === "explicit";
    let authResult: PreparedAuthChoiceResult;
    try {
      assertCurrent?.();
      const selectedAuthChoice = authChoice;
      // Keeping the current model would check a possibly paid model with the free sign-in, so a
      // free choice returns its model to be selected for this agent below.
      const manifestChoice = resolveManifestProviderAuthChoice(selectedAuthChoice, {
        config: nextConfig,
        workspaceDir: target.workspaceDir,
        includeUntrustedWorkspacePlugins: false,
      });
      freeStart = manifestChoice?.onboardingFree
        ? { authChoice: manifestChoice.choiceId, pluginId: manifestChoice.pluginId }
        : undefined;
      const prepare = async (
        authPrompter: WizardPrompter,
        beforePersistentEffect?: () => Promise<void>,
      ) =>
        await prepareAuthChoice({
          authChoice: selectedAuthChoice,
          config: agentScopedModels ? prepareAgentModelDefaults(nextConfig, target) : nextConfig,
          prompter: authPrompter,
          runtime,
          agentId: target.agentId,
          agentDir: params.agentDir ?? target.agentDir,
          workspaceDir: target.workspaceDir,
          setDefaultModel: !freeStart,
          preserveExistingDefaultModel: true,
          env,
          assertCurrent,
          ...(beforePersistentEffect ? { beforePersistentEffect } : {}),
          opts: {
            ...opts,
            token: opts.authChoice === "apiKey" && opts.token ? opts.token : undefined,
          },
        });
      if (authChoiceFromPrompt) {
        const outcome = await runWizardStepWithBackFromFirstPrompt(
          prompter,
          async (authPrompter, lockBack) => await prepare(authPrompter, async () => lockBack()),
        );
        if (outcome.status === "back") {
          ({ nextConfig, authProfiles, persistAuthProfiles, freeStart } = previous);
          continue;
        }
        authResult = outcome.value;
      } else {
        authResult = await prepare(prompter);
      }
    } catch (error) {
      if (
        error instanceof WizardCancelledError ||
        error instanceof ConfigMutationConflictError ||
        !authChoiceFromPrompt
      ) {
        throw error;
      }
      await prompter.note(
        [formatErrorMessage(error), t("wizard.setup.authChoiceFailedRetry")].join("\n"),
        t("wizard.setup.authChoiceFailedTitle"),
      );
      continue;
    }
    nextConfig = agentScopedModels
      ? projectAgentModelDefaults(nextConfig, target, authResult.config)
      : authResult.config;
    authProfiles = authResult.authProfiles;
    persistAuthProfiles = authResult.persistAuthProfiles;
    if (authResult.retrySelection) {
      if (authChoiceFromPrompt) {
        replacementBaseConfig = nextConfig;
        continue;
      }
      break;
    }
    if (authResult.agentModelOverride) {
      nextConfig = applyOnboardingPrimaryModel(nextConfig, target, authResult.agentModelOverride);
    }
    if (authResult.utilityModelOverride) {
      nextConfig = applyOnboardingUtilityModel(nextConfig, target, authResult.utilityModelOverride);
      if (authChoiceFromPrompt && !resolveAgentEffectiveModelPrimary(nextConfig, target.agentId)) {
        await prompter.note(t("wizard.setup.utilityOnlyNote"), t("wizard.setup.utilityOnlyTitle"));
        utilityStage = { authProfiles, persistAuthProfiles };
        replacementBaseConfig = nextConfig;
        continue;
      }
      break;
    }

    const authChoiceModelSelectionPolicy = await resolveAuthChoiceModelSelectionPolicy({
      authChoice,
      config: nextConfig,
      workspaceDir: target.workspaceDir,
      resolvePreferredProviderForAuthChoice,
    });
    const shouldPromptModelSelection =
      !freeStart &&
      (authChoiceFromPrompt ||
        (authChoiceModelSelectionPolicy.promptWhenAuthChoiceProvided &&
          (!params.preserveExistingModelSelection ||
            !authChoiceModelSelectionPolicy.allowKeepCurrent)));
    if (shouldPromptModelSelection) {
      const modelSelection = await promptDefaultModel({
        config: nextConfig,
        configBeforeSetup: replacementBaseConfig,
        prompter,
        allowKeep: authChoiceModelSelectionPolicy.allowKeepCurrent,
        includeProviderPluginSetups: true,
        preferredProvider: authChoiceModelSelectionPolicy.preferredProvider,
        browseCatalogOnDemand: true,
        agentId: target.agentId,
        agentDir: target.agentDir,
        workspaceDir: target.workspaceDir,
        runtime,
      });
      if (modelSelection.config) {
        nextConfig = modelSelection.config;
      }
      if (modelSelection.model) {
        nextConfig = applyOnboardingPrimaryModel(nextConfig, target, modelSelection.model);
      }
    }

    await warnIfModelConfigLooksOff(nextConfig, prompter, {
      agentId: target.agentId,
      agentDir: target.agentDir,
      pendingAuthProfiles: authProfiles,
    });
    break;
  }
  if (!utilityStage) {
    return { config: nextConfig, authProfiles, persistAuthProfiles, freeStart };
  }
  const staged = utilityStage;
  const agentPersist = persistAuthProfiles;
  return {
    config: nextConfig,
    authProfiles: [...staged.authProfiles, ...authProfiles],
    persistAuthProfiles: async (profiles) => {
      await staged.persistAuthProfiles();
      await agentPersist(profiles);
    },
    freeStart,
  };
}
