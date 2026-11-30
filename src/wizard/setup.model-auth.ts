// Model/auth provider selection step shared by the classic wizard and bootstrap onboarding.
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
import { WizardCancelledError, type WizardPrompter } from "./prompts.js";
import { readSetupConfigAuthority } from "./setup.shared.js";

export type SetupModelAuthCandidate = {
  config: OpenClawConfig;
  authProfiles: PreparedAuthChoiceResult["authProfiles"];
  persistAuthProfiles: PreparedAuthChoiceResult["persistAuthProfiles"];
};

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

/**
 * Run the provider auth-choice + default-model selection loop. When
 * `opts.authChoice` is set the prompt is skipped and the flag drives the flow
 * (public onboarding automation contract).
 */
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
  signal?: AbortSignal;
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
  const authChoiceFromPrompt = opts.authChoice === undefined;
  let authChoice: AuthChoice | undefined = opts.authChoice;
  let promptAuthChoiceGrouped:
    | (typeof import("../commands/auth-choice-prompt.js"))["promptAuthChoiceGrouped"]
    | undefined;
  let isKeepCurrentAuthChoice:
    | (typeof import("../commands/auth-choice-prompt.js"))["isKeepCurrentAuthChoice"]
    | undefined;
  let detectedProviderIds: ReadonlySet<string> | undefined;
  // Staged credentials of a utility-only choice, kept while the agent's provider is chosen.
  let utilityStage: Omit<SetupModelAuthCandidate, "config"> | undefined;
  // Auth/model proposals copy config; they do not change the admitted setup owner.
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
    detectedProviderIds = await detectAvailableSetupProviderIds({
      config: nextConfig,
      workspaceDir: target.workspaceDir,
      env,
    });
  }
  while (true) {
    if (authChoiceFromPrompt) {
      authChoice = await promptAuthChoiceGrouped!({
        prompter,
        includeSkip: true,
        config: nextConfig,
        workspaceDir: target.workspaceDir,
        allowKeepCurrentProvider: true,
        detectedProviderIds,
      });
    }
    if (authChoice === undefined) {
      throw new WizardCancelledError(t("wizard.setup.authChoiceRequired"));
    }
    if (isKeepCurrentAuthChoice?.(authChoice)) {
      break;
    }

    // A new auth choice replaces the rejected candidate instead of layering onto it.
    nextConfig = replacementBaseConfig;
    authProfiles = [];
    persistAuthProfiles = async () => {};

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
      const customResult = await promptCustomApiConfig({
        prompter,
        runtime,
        config: nextConfig,
        target,
        secretInputMode: opts.secretInputMode,
        setAsPrimary: !params.preserveExistingModelSelection,
        verification: "deferred",
      });
      const custom = prepareCustomSetupCredentials(customResult);
      nextConfig = custom.config;
      authProfiles = custom.profiles;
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
    if (authChoice === "skip") {
      // Explicit skip should stay cold: do not bootstrap auth/profile machinery
      // or run model/auth checks when the caller already chose to skip setup.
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
    ] = await Promise.all([
      import("../commands/auth-choice.apply.js"),
      import("../commands/auth-choice.model-check.js"),
      import("../plugins/provider-auth-choice-preference.js"),
      import("../flows/model-picker.js"),
    ]);
    prompter.disableBackNavigation?.();
    const agentScopedModels = nextConfig.agents?.ownership === "explicit";
    let authResult: PreparedAuthChoiceResult;
    try {
      assertCurrent?.();
      authResult = await prepareAuthChoice({
        authChoice,
        config: agentScopedModels ? prepareAgentModelDefaults(nextConfig, target) : nextConfig,
        prompter,
        runtime,
        agentId: target.agentId,
        agentDir: params.agentDir ?? target.agentDir,
        workspaceDir: target.workspaceDir,
        setDefaultModel: true,
        preserveExistingDefaultModel: true,
        env,
        assertCurrent,
        ...(params.signal ? { signal: params.signal } : {}),
        opts: {
          ...opts,
          token: opts.authChoice === "apiKey" && opts.token ? opts.token : undefined,
        },
      });
    } catch (error) {
      // Provider setup failures (missing CLI login, unreachable endpoint, ...)
      // must not kill the whole wizard: earlier answers only persist later, so
      // re-prompt instead. Explicit --auth-choice callers still fail loudly.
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
      // A utility-only provider (e.g. Apple Foundation Models) cannot serve agent chat. Without
      // an agent model the first turn falls back to a provider the user never set up, so keep
      // the utility setup and ask for the agent's provider next.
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
      authChoiceFromPrompt ||
      (authChoiceModelSelectionPolicy.promptWhenAuthChoiceProvided &&
        (!params.preserveExistingModelSelection ||
          !authChoiceModelSelectionPolicy.allowKeepCurrent));
    if (shouldPromptModelSelection) {
      const modelSelection = await promptDefaultModel({
        config: nextConfig,
        configBeforeSetup: replacementBaseConfig,
        prompter,
        allowKeep: authChoiceModelSelectionPolicy.allowKeepCurrent,
        includeProviderPluginSetups: true,
        ...(params.signal ? { signal: params.signal } : {}),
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
    return { config: nextConfig, authProfiles, persistAuthProfiles };
  }
  const staged = utilityStage;
  const agentPersist = persistAuthProfiles;
  return {
    config: nextConfig,
    authProfiles: [...staged.authProfiles, ...authProfiles],
    // Verification may rename the agent credential to a temporary setup profile.
    persistAuthProfiles: async (profiles) => {
      await staged.persistAuthProfiles();
      await agentPersist(profiles);
    },
  };
}
