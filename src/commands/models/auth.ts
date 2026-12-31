import { cancel } from "@clack/prompts";
import { expectDefined } from "@openclaw/normalization-core";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { removeProviderAuthProfilesWithLock } from "../../agents/auth-profiles.js";
import { resolveDefaultTokenProfileId } from "../../agents/auth-profiles/identity.js";
import { upsertAuthProfileWithLockOrThrow } from "../../agents/auth-profiles/profiles.js";
import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "../../agents/auth-profiles/store-runtime.js";
import type { AuthProfileCredential } from "../../agents/auth-profiles/types.js";
import { normalizeProviderId } from "../../agents/model-ref-shared.js";
import { isCliProvider } from "../../agents/model-selection-cli.js";
import { formatCliCommand } from "../../cli/command-format.js";
import { parseDurationMs } from "../../cli/parse-duration.js";
import { logConfigUpdated } from "../../config/logging.js";
import { normalizeAgentModelRefForConfig } from "../../config/model-input.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  materializeUtilityModelSeparation,
  resolveUtilityModelSeparationError,
} from "../../config/utility-model-separation-migration.js";
import {
  applyProviderAuthConfigPatchWithNormalization,
  pickAuthMethod,
  restorePriorAgentsDefaultsModelUnlessOptIn,
  resolveProviderMatch,
} from "../../plugins/provider-auth-choice-helpers.js";
import { resolveManifestDeclaredProviderAuthChoices } from "../../plugins/provider-auth-choices.js";
import {
  createProviderAuthConfigPatch,
  writeProviderAuthConfig,
} from "../../plugins/provider-auth-config.js";
import { readProviderAuthFailure } from "../../plugins/provider-auth-failure.js";
import { applyAuthProfileConfig } from "../../plugins/provider-auth-helpers.js";
import { runProviderPluginAuthMethodUnpersisted } from "../../plugins/provider-auth-method.js";
import { persistProviderAuthProfilesAfterLogin } from "../../plugins/provider-auth-persistence.js";
import {
  createSetupOnlyLoginError,
  sortProvidersForLogin,
} from "../../plugins/provider-login-options.js";
import { applyPrimaryModel } from "../../plugins/provider-model-primary.js";
import type {
  ProviderAuthMethod,
  ProviderAuthResult,
  ProviderPlugin,
} from "../../plugins/types.js";
import { ExitError, type RuntimeEnv } from "../../runtime.js";
import {
  ProviderAuthConfigApplyError,
  ProviderCredentialsSavedError,
} from "../../shared/provider-auth-result.js";
import { isRecord } from "../../utils.js";
import { normalizeSecretInput } from "../../utils/normalize-secret-input.js";
import { createClackPrompter } from "../../wizard/clack-prompter.js";
import { validateAnthropicSetupToken } from "../auth-token.js";
import {
  confirm as clackConfirm,
  password as clackPassword,
  select as clackSelect,
  text as clackText,
} from "../configure.shared.js";
import { applyOnboardingUtilityModel, prepareAgentModelDefaults } from "../onboard-agent-target.js";
import { repairModelSelectionRuntimePlugins } from "../runtime-plugin-install.js";
import { offerSavedAuthProfileName } from "./auth-account-name.js";
import { saveModelProviderApiKey } from "./auth-api-key.js";
import {
  listProvidersWithTokenMethods,
  resolveModelsAuthContext,
  resolveRequestedLoginProviderOrThrow,
  type ResolvedModelsAuthContext,
} from "./auth-context.js";
import { tryImportProviderCredential } from "./auth-credential-import.js";
import { formatProviderAuthFailureForCli } from "./auth-login-gateway.js";
import type {
  ModelsAuthLoginFlowOptions,
  ModelsAuthLoginFlowResult,
  ModelsAuthLoginOptions,
} from "./auth-login.types.js";
import {
  looksLikeOpenAIApiKey,
  normalizeManualAuthProvider,
  readPipedStdin,
  resolveManualTokenExpiryMs,
  resolvePasteTokenAgentFlag,
} from "./auth-manual-input.js";
import {
  allowLoginProviderModels,
  allowProviderModelsInConfig,
  applyProviderLoginDefaultModel,
  withoutProviderModelPolicy,
} from "./auth-model-policy.js";
import {
  refreshProviderAuthAfterLogin,
  refreshRunningGatewayAuthState,
  refreshSavedAuthAfterSettingsFailure,
  type ModelAuthRefreshOutcome,
} from "./auth-refresh.js";
import {
  resolveReloginProfileIdentity,
  snapshotReloginAuthProfiles,
} from "./auth-relogin-identity.js";
import { resolveLoginConnectionResult } from "./auth-runtime-staging.js";
import { isSharedGatewayForCliLogin, showModelsAuthScopeNote } from "./auth-scope-note.js";
import { hasShadowedSignIn, listImportedSignIn, listShadowedSignIns } from "./auth-sign-ins.js";
import {
  loadValidConfigSnapshotOrThrow,
  resolveModelsTargetAgent,
  updateConfig,
} from "./shared.js";

export type { ModelsAuthLoginFlowOptions, ModelsAuthLoginFlowResult } from "./auth-login.types.js";

function guardCancel<T>(value: T | typeof import("@clack/prompts").CANCEL_SYMBOL): T {
  if (typeof value === "symbol") {
    cancel("Cancelled.");
    throw new ExitError(0);
  }
  return value;
}

const confirm = async (params: Parameters<typeof clackConfirm>[0]) =>
  guardCancel(await clackConfirm(params));
const text = async (params: Parameters<typeof clackText>[0]) =>
  guardCancel(await clackText(params));
const password = async (params: Parameters<typeof clackPassword>[0]) =>
  guardCancel(await clackPassword(params));
const select = async <T>(params: Parameters<typeof clackSelect<T>>[0]) =>
  guardCancel(await clackSelect(params));

async function runProviderAuthMethod(
  params: Omit<ModelsAuthLoginFlowOptions, "provider" | "method" | "config"> &
    Omit<ResolvedModelsAuthContext, "providers"> & {
      provider: ProviderPlugin;
      method: ProviderAuthMethod;
      existingProfiles?: Readonly<Record<string, AuthProfileCredential>>;
      allowMissingReusedProfile?: boolean;
      offerAccountName?: boolean;
    },
) {
  params.signal?.throwIfAborted();
  params.assertCurrent?.();
  const credentialOnly = params.credentialOnly || params.sharedCredentials;
  const utilityTarget = !credentialOnly && params.method.wizard?.modelTarget === "utility";
  if (utilityTarget) {
    const error = resolveUtilityModelSeparationError(params.config);
    if (error) {
      throw new Error(error);
    }
  }
  const store = await loadAuthProfileStoreWithoutExternalProfilesAsync(params.agentDir);
  const existingProfiles = Object.entries(store.profiles)
    .filter(
      ([profileId, credential]) =>
        credential.provider === params.provider.id &&
        (!params.profileId || profileId === params.profileId),
    )
    .map(([profileId, credential]) => ({ profileId, credential }));
  const result = await runProviderPluginAuthMethodUnpersisted({
    method: params.method,
    config: params.config,
    existingProfiles,
    credentialOnly,
    assertCurrent: params.assertCurrent,
    env: params.env ?? process.env,
    agentDir: params.agentDir,
    workspaceDir: params.workspaceDir,
    prompter: params.prompter,
    runtime: params.runtime,
    allowSecretRefPrompt: false,
    isRemote: params.isRemote,
    signal: params.signal,
    openUrl: params.openUrl,
    nodes: params.nodes,
    browserAuthorization: params.browserAuthorization,
  });
  params.signal?.throwIfAborted();
  const { connectionResult, stagesRuntimePolicy } = resolveLoginConnectionResult({
    result,
    config: params.config,
    agentId: params.agentId,
    providerId: params.provider.id,
    ownerPluginId: params.ownerPluginId,
    credentialOnly,
    // Shared credentials change no agent's model settings, so stage no runtime policy.
    stageRuntimePolicy: !params.sharedCredentials,
  });
  const resolvedIdentity = resolveReloginProfileIdentity({
    profiles: connectionResult.profiles,
    requestedProfileId: params.profileId,
    existingProfiles: params.existingProfiles,
    method: params.method,
    allowMissingReusedProfile: params.allowMissingReusedProfile,
  });
  const profiles = resolvedIdentity.profiles;

  const login = {
    ...params,
    result: connectionResult,
    profiles,
    env: params.env ?? process.env,
    validateCurrentCredential: resolvedIdentity.validateCurrentCredential,
  };
  let authRefresh: ModelAuthRefreshOutcome;
  const setPrimaryDefault = login.setDefault && !utilityTarget;
  let utilityModelPreserved = false;
  const defaultModel = login.result.defaultModel
    ? normalizeAgentModelRefForConfig(login.result.defaultModel)
    : undefined;
  const persistedProfiles: ProviderAuthResult["profiles"] = [];
  const loginConfig = applyProviderAuthConfigPatchWithNormalization(login.config, {});
  const configPatch = login.result.configPatch
    ? createProviderAuthConfigPatch(
        loginConfig,
        restorePriorAgentsDefaultsModelUnlessOptIn({
          cfg: applyProviderAuthConfigPatchWithNormalization(
            loginConfig,
            profiles.length > 0
              ? withoutProviderModelPolicy(login.result.configPatch, loginConfig)
              : login.result.configPatch,
            {
              replaceDefaultModels: login.result.replaceDefaultModels,
            },
          ),
          priorAgentsDefaultsModel: loginConfig.agents?.defaults?.model,
          setDefault: setPrimaryDefault,
        }),
      )
    : undefined;
  const shouldUpdateConfig =
    (isRecord(configPatch) && Object.keys(configPatch).length > 0) ||
    Boolean((setPrimaryDefault || utilityTarget) && defaultModel) ||
    hasShadowedSignIn(loginConfig, profiles);
  if (profiles.length > 0 || shouldUpdateConfig) {
    await login.beforePersistentEffect?.();
  }

  try {
    for (const candidate of profiles) {
      const persisted = await persistProviderAuthProfilesAfterLogin({
        profiles: [candidate],
        beforeWrite: login.assertCurrent,
        validateCurrentCredential: login.validateCurrentCredential,
        config: login.config,
        env: login.env,
        agentDir: login.agentDir,
        ...(login.env?.OPENCLAW_STATE_DIR ? { stateDir: login.env.OPENCLAW_STATE_DIR } : {}),
      });
      const profile = expectDefined(persisted[0], "persisted auth profile");
      persistedProfiles.push(profile);
      login.assertCurrent?.();
    }

    if (shouldUpdateConfig) {
      const updated = await writeProviderAuthConfig({
        config: login.config,
        configSnapshot: login.configSnapshot,
        configPatch,
        credentialsSaved: persistedProfiles.length > 0,
        beforeCommit: login.assertCurrent,
        writeOptions: { assertCurrent: login.assertCurrent },
        finalizeConfig: (replayed, cfg) => {
          const next = restorePriorAgentsDefaultsModelUnlessOptIn({
            cfg: listShadowedSignIns(replayed, persistedProfiles),
            priorAgentsDefaultsModel: cfg.agents?.defaults?.model,
            setDefault: setPrimaryDefault,
          });
          if (utilityTarget && defaultModel) {
            const separated = materializeUtilityModelSeparation(next, cfg).config;
            utilityModelPreserved =
              prepareAgentModelDefaults(separated, login).agents?.defaults?.utilityModel !==
              undefined;
            return utilityModelPreserved
              ? separated
              : applyOnboardingUtilityModel(separated, login, defaultModel);
          }
          if (setPrimaryDefault && defaultModel) {
            return profiles.length > 0
              ? applyProviderLoginDefaultModel(next, defaultModel)
              : applyPrimaryModel(next, defaultModel);
          }
          return next;
        },
      });
      if (defaultModel) {
        const warnings = await repairModelSelectionRuntimePlugins({
          cfg: updated,
          model: defaultModel,
          agentId: login.agentId,
          // Repair may await lifecycle leases and package work before it
          // installs or records a runtime plugin; the login caller (for example
          // a chat owner) must still be authorized at each of those effects.
          beforePersistentEffect: async () => {
            await login.beforePersistentEffect?.();
            login.assertCurrent?.();
          },
        });
        for (const warning of warnings) {
          login.runtime.error?.(warning);
        }
      }
      logConfigUpdated(login.runtime);
    }

    authRefresh = await refreshProviderAuthAfterLogin(login);

    for (const profile of persistedProfiles) {
      login.runtime.log(
        `Auth profile: ${profile.profileId} (${profile.credential.provider}/${profile.credential.type})`,
      );
    }
    if (utilityTarget && defaultModel) {
      login.runtime.log(
        utilityModelPreserved
          ? `Existing utility model unchanged (provider model available: ${defaultModel})`
          : `Utility model set to ${defaultModel}`,
      );
      if (login.setDefault) {
        login.runtime.log(
          "Ignoring --set-default: this provider supplies a utility model, not a primary model.",
        );
      }
    } else if (defaultModel) {
      login.runtime.log(
        login.setDefault
          ? `Default model set to ${defaultModel}`
          : `Default model available: ${defaultModel} (current default unchanged; run ${formatCliCommand(`openclaw models set ${defaultModel}`)} to apply)`,
      );
    }
    if (login.result.notes && login.result.notes.length > 0) {
      await login.prompter.note(login.result.notes.join("\n"), "Provider notes");
    }
  } catch (error) {
    if (error instanceof ProviderAuthConfigApplyError) {
      await refreshSavedAuthAfterSettingsFailure(login);
    }
    if (persistedProfiles.length > 0 && !(error instanceof ProviderCredentialsSavedError)) {
      throw new ProviderCredentialsSavedError(
        error instanceof Error
          ? `Provider credentials were saved, but sign-in did not finish: ${error.message}`
          : "Provider credentials were saved, but sign-in did not finish.",
        { cause: error },
      );
    }
    throw error;
  }
  // Harness-owned logins save no credential profile; their staged runtime
  // policy is the success signal that the provider's models should become
  // visible, or restricted model lists keep hiding the just-connected provider.
  const modelAccess =
    (persistedProfiles.length > 0 || stagesRuntimePolicy) && !params.sharedCredentials
      ? await allowLoginProviderModels(params, params.agentId, params.provider.id)
      : undefined;
  if (params.offerAccountName && !resolvedIdentity.reconnect) {
    await offerSavedAuthProfileName(persistedProfiles, store, login);
  }
  const stagedRuntimePolicy = stagesRuntimePolicy ? (true as const) : undefined;
  return { result, profiles: persistedProfiles, authRefresh, modelAccess, stagedRuntimePolicy };
}

export async function modelsAuthSetupTokenCommand(
  opts: { provider?: string; yes?: boolean; agent?: string },
  runtime: RuntimeEnv,
) {
  if (!process.stdin.isTTY) {
    const agentFlag = resolvePasteTokenAgentFlag(opts.agent);
    throw new Error(
      `setup-token requires an interactive TTY. In automation, use ${formatCliCommand(`openclaw models auth paste-token --provider <provider>${agentFlag}`)} instead.`,
    );
  }

  const context = await resolveModelsAuthContext({
    requestedProvider: opts.provider,
    rawAgentId: opts.agent,
  });
  const tokenProviders = listProvidersWithTokenMethods(context.providers);
  if (tokenProviders.length === 0) {
    throw new Error(
      `No provider token-auth plugins found. Install one via \`${formatCliCommand("openclaw plugins install")}\`.`,
    );
  }

  const provider =
    resolveRequestedLoginProviderOrThrow(tokenProviders, opts.provider) ?? tokenProviders[0]!;

  if (!opts.yes) {
    const proceed = await confirm({
      message: `Continue with ${provider.label} token auth?`,
      initialValue: true,
    });
    if (!proceed) {
      return;
    }
  }

  const prompter = createClackPrompter();
  const method = await pickAuthMethod({ provider, prompter, tokenOnly: true });
  if (!method) {
    throw new Error(`Provider "${provider.id}" does not expose a token auth method.`);
  }

  await runProviderAuthMethod({
    ...context,
    provider,
    method,
    runtime,
    prompter,
  });
}

type ManualAuthOptions = { provider?: string; profileId?: string; agent?: string };

export async function modelsAuthPasteTokenCommand(
  opts: ManualAuthOptions & { expiresIn?: string },
  runtime: RuntimeEnv,
) {
  await pasteManualAuthCredential(opts, runtime, "token");
}

export async function modelsAuthPasteApiKeyCommand(opts: ManualAuthOptions, runtime: RuntimeEnv) {
  await pasteManualAuthCredential(opts, runtime, "api_key");
}

async function pasteManualAuthCredential(
  opts: ManualAuthOptions & { expiresIn?: string },
  runtime: RuntimeEnv,
  mode: "token" | "api_key",
) {
  const config = (await loadValidConfigSnapshotOrThrow()).runtimeConfig;
  const { agentId, agentDir } = resolveModelsTargetAgent(config, opts.agent ?? undefined, {
    kind: "mutation",
  });
  const provider = normalizeManualAuthProvider(opts.provider ?? "");
  const tokenProfileId =
    mode === "token"
      ? normalizeOptionalString(opts.profileId) || resolveDefaultTokenProfileId(provider)
      : undefined;
  const input = normalizeSecretInput(
    process.stdin.isTTY
      ? await password({
          message: `Paste ${mode === "token" ? "token" : "API key"} for ${provider}`,
        })
      : await readPipedStdin(),
  );
  const invalid = !input.trim()
    ? "Required"
    : mode === "api_key"
      ? undefined
      : provider === "anthropic"
        ? validateAnthropicSetupToken(input.replaceAll(/\s+/g, ""))
        : provider === "openai" && looksLikeOpenAIApiKey(input)
          ? `That looks like an OpenAI API key. Use ${formatCliCommand(`openclaw models auth paste-api-key --provider openai${resolvePasteTokenAgentFlag(opts.agent)}`)} for API-key auth.`
          : undefined;
  if (invalid) {
    throw new Error(invalid);
  }
  let profileId = tokenProfileId;
  let warning: string | undefined;
  let modelAccess: string | undefined;
  if (tokenProfileId !== undefined) {
    const token =
      provider === "anthropic"
        ? input.replaceAll(/\s+/g, "").trim()
        : (normalizeOptionalString(input) ?? "");
    const expires = resolveManualTokenExpiryMs(opts.expiresIn);
    await upsertAuthProfileWithLockOrThrow({
      profileId: tokenProfileId,
      credential: { type: "token", provider, token, ...(expires ? { expires } : {}) },
      agentDir,
    });
    await updateConfig((cfg) => {
      const next = applyAuthProfileConfig(cfg, {
        profileId: tokenProfileId,
        provider,
        mode: "token",
      });
      modelAccess = allowProviderModelsInConfig(next, agentId, provider);
      return next;
    });
  } else {
    ({ profileId, warning, modelAccess } = await saveModelProviderApiKey({
      config,
      provider,
      apiKey: input,
      agentId,
      agentDir,
      profileId: normalizeOptionalString(opts.profileId),
      keepSharedKey: true,
      agentSelector: opts.agent,
    }));
  }
  await refreshRunningGatewayAuthState(agentId, "login", runtime);
  if (warning) {
    runtime.error(warning);
  }
  logConfigUpdated(runtime);
  runtime.log(`Auth profile: ${profileId} (${provider}/${mode})`);
  if (modelAccess) {
    runtime.log(modelAccess);
  }
  if (mode === "token" && provider === "anthropic") {
    runtime.log("Anthropic setup-token auth is supported in OpenClaw.");
    runtime.log("OpenClaw prefers Claude CLI reuse when it is available on the host.");
    runtime.log("Anthropic staff told us this OpenClaw path is allowed again.");
  }
}

export async function modelsAuthAddCommand(opts: { agent?: string }, runtime: RuntimeEnv) {
  if (!process.stdin.isTTY) {
    const agentFlag = resolvePasteTokenAgentFlag(opts.agent);
    throw new Error(
      `models auth add requires an interactive TTY. In automation, use ${formatCliCommand(`openclaw models auth paste-token --provider <provider>${agentFlag}`)} when token auth is available.`,
    );
  }

  const context = await resolveModelsAuthContext({ rawAgentId: opts.agent });
  const tokenProviders = listProvidersWithTokenMethods(context.providers);

  const provider = await select({
    message: "Token provider",
    options: [
      ...tokenProviders.map((providerPlugin) => ({
        value: providerPlugin.id,
        label: providerPlugin.id,
        hint: providerPlugin.docsPath ? `Docs: ${providerPlugin.docsPath}` : undefined,
      })),
      { value: "custom", label: "custom (type provider id)" },
    ],
  });

  const providerId =
    provider === "custom"
      ? normalizeProviderId(
          await text({
            message: "Provider id",
            validate: (value) => (value?.trim() ? undefined : "Required"),
          }),
        )
      : provider;

  const providerPlugin =
    provider === "custom" ? null : resolveRequestedLoginProviderOrThrow(tokenProviders, providerId);
  if (providerPlugin) {
    const tokenMethods = providerPlugin.auth.filter((method) => method.kind === "token");
    const methodId = await select({
      message: "Token method",
      options: [
        ...tokenMethods.map((method) => ({
          value: method.id,
          label: method.label,
          hint: method.hint,
        })),
        { value: "paste", label: "paste token" },
      ],
    });
    if (methodId !== "paste") {
      const prompter = createClackPrompter();
      await runProviderAuthMethod({
        ...context,
        provider: providerPlugin,
        method: expectDefined(
          tokenMethods.find((candidate) => candidate.id === methodId),
          "token method offered by the select above",
        ),
        runtime,
        prompter,
      });
      return;
    }
  }

  const profileIdDefault = resolveDefaultTokenProfileId(providerId);
  const profileId = (
    await text({
      message: "Profile id",
      initialValue: profileIdDefault,
      validate: (value) => (value?.trim() ? undefined : "Required"),
    })
  ).trim();

  const wantsExpiry = await confirm({
    message: "Does this token expire?",
    initialValue: false,
  });
  const expiresIn = wantsExpiry
    ? (
        await text({
          message: "Expires in (duration)",
          initialValue: "365d",
          validate: (value) => {
            try {
              parseDurationMs(value ?? "", { defaultUnit: "d" });
              return undefined;
            } catch {
              return "Invalid duration (e.g. 365d, 12h, 30m)";
            }
          },
        })
      ).trim()
    : undefined;

  await modelsAuthPasteTokenCommand(
    { provider: providerId, profileId, expiresIn, agent: opts.agent },
    runtime,
  );
}

export async function runModelsAuthLoginFlowCore(
  opts: ModelsAuthLoginFlowOptions,
): Promise<ModelsAuthLoginFlowResult> {
  return runModelsAuthLoginFlow(opts, () => true);
}

export async function runModelsAuthLoginFlowForGateway(
  opts: ModelsAuthLoginFlowOptions,
  offerAccountName: boolean,
): Promise<ModelsAuthLoginFlowResult> {
  return runModelsAuthLoginFlow(
    opts,
    (config) => opts.isRemote === false && isSharedGatewayForCliLogin(config),
    offerAccountName,
  );
}

async function runModelsAuthLoginFlow(
  opts: ModelsAuthLoginFlowOptions,
  showScopeNote: (config: OpenClawConfig) => boolean | Promise<boolean>,
  offerAccountName = false,
): Promise<ModelsAuthLoginFlowResult> {
  const requestedProviderId = opts.provider
    ? normalizeManualAuthProvider(opts.provider)
    : undefined;
  let context = await resolveModelsAuthContext({
    requestedProvider: requestedProviderId,
    rawAgentId: opts.agent,
    config: opts.config,
    ownerPluginId: opts.ownerPluginId,
  });
  if (context.sharedCredentials && opts.setDefault) {
    throw new Error("Shared sign-in cannot set a default model. Pass --agent <id> to set one.");
  }
  const prompter = opts.prompter;
  let authProviders = context.providers.filter((provider) => provider.auth.length > 0);
  let requestedProvider = requestedProviderId
    ? resolveProviderMatch(authProviders, requestedProviderId)
    : null;
  const useProviderPicker =
    !opts.ownerPluginId &&
    requestedProviderId !== undefined &&
    requestedProvider === null &&
    isCliProvider(requestedProviderId, context.config);
  if (useProviderPicker) {
    context = await resolveModelsAuthContext({
      rawAgentId: opts.agent,
      config: context.config,
    });
    authProviders = context.providers.filter((provider) => provider.auth.length > 0);
  }
  if (authProviders.length === 0) {
    throw new Error(
      `No provider plugins found. Install one via \`${formatCliCommand("openclaw plugins install")}\`.`,
    );
  }
  if (useProviderPicker) {
    await prompter.note(
      `Provider "${requestedProviderId}" uses its own CLI login. Select a provider with an OpenClaw auth flow.`,
      "Provider auth",
    );
  } else if (requestedProviderId && !requestedProvider) {
    requestedProvider = resolveRequestedLoginProviderOrThrow(authProviders, requestedProviderId);
  }
  if (context.sharedCredentials || (await showScopeNote(context.config))) {
    await showModelsAuthScopeNote(prompter, context.agentId, context.sharedCredentials);
  }
  const selectedProvider =
    requestedProvider ??
    (await prompter
      .select({
        message: "Select a provider",
        searchable: true,
        options: sortProvidersForLogin(authProviders, context).map((provider) => ({
          value: provider.id,
          label: provider.label,
          hint: provider.docsPath ? `Docs: ${provider.docsPath}` : undefined,
        })),
      })
      .then((id) => resolveProviderMatch(authProviders, id)));

  if (!selectedProvider) {
    throw new Error(
      `Unknown provider. Run ${formatCliCommand("openclaw models status")} or ${formatCliCommand("openclaw plugins list")} to see available provider plugins.`,
    );
  }

  if (opts.ownerPluginId && selectedProvider.id !== opts.provider) {
    throw new Error("The selected provider login is no longer available.");
  }

  // A login only saves a connection. A free start must also select its model, so setup owns it.
  const setupOnly = opts.ownerPluginId
    ? []
    : resolveManifestDeclaredProviderAuthChoices({
        config: context.config,
        includeUntrustedWorkspacePlugins: false,
      }).filter(
        (choice) =>
          choice.onboardingFree &&
          normalizeProviderId(choice.providerId) === normalizeProviderId(selectedProvider.id),
      );
  const requestedSetup = setupOnly.find(
    (choice) => choice.methodId === opts.method?.trim().toLowerCase(),
  );
  if (requestedSetup) {
    throw createSetupOnlyLoginError(requestedSetup);
  }
  const chosenMethod = opts.ownerPluginId
    ? selectedProvider.auth.find((method) => method.id === opts.method)
    : await pickAuthMethod({
        provider: {
          ...selectedProvider,
          auth: selectedProvider.auth.filter(
            (method) => !setupOnly.some((choice) => choice.methodId === method.id),
          ),
        },
        requestedMethod: opts.method,
        prompter,
        config: context.config,
      });

  if (!chosenMethod) {
    throw new Error(
      opts.ownerPluginId
        ? "The selected provider login is no longer available."
        : `Unknown auth method. Run ${formatCliCommand("openclaw models auth login --provider " + selectedProvider.id)} without --method to choose interactively.`,
    );
  }

  const existingProfiles = await snapshotReloginAuthProfiles({
    agentDir: context.agentDir,
    method: chosenMethod,
  });
  const imported =
    !opts.credentialOnly &&
    !context.sharedCredentials &&
    !opts.force &&
    !opts.profileId &&
    !opts.setDefault
      ? await tryImportProviderCredential({
          method: chosenMethod,
          providerId: selectedProvider.id,
          config: context.config,
          agentId: context.agentId,
          runtime: opts.runtime,
          signal: opts.signal,
          beforePersistentEffect: opts.beforePersistentEffect,
        })
      : undefined;
  if (imported && "unavailableReason" in imported) {
    await prompter.note(imported.unavailableReason, "Existing CLI sign-in");
  } else if (imported) {
    await listImportedSignIn(context.config, imported, opts);
    const authRefresh = await refreshProviderAuthAfterLogin({ ...opts, agentId: context.agentId });
    opts.runtime.log(
      `Auth profile: ${imported.profileId} (${imported.provider}/${imported.mode}, imported)`,
    );
    const modelAccess = await allowLoginProviderModels(
      { ...opts, config: context.config },
      context.agentId,
      selectedProvider.id,
    );
    return {
      providerId: selectedProvider.id,
      methodId: chosenMethod.id,
      authRefresh,
      ...(modelAccess ? { modelAccess } : {}),
      imported: true,
      profiles: [
        { profileId: imported.profileId, provider: imported.provider, mode: imported.mode },
      ],
    };
  }

  const forceLogin = Boolean(opts.force);
  if (forceLogin) {
    await opts.beforePersistentEffect?.();
    try {
      const clearedStore = await removeProviderAuthProfilesWithLock({
        cfg: context.config,
        provider: selectedProvider.id,
        agentDir: context.agentDir,
      });
      if (!clearedStore) {
        throw new Error(
          "auth store is busy; close other OpenClaw commands using this state directory and retry",
        );
      }
      opts.runtime.log(
        `Removed cached auth profiles for provider "${selectedProvider.id}" (--force). Running fresh auth flow.`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Could not clear cached profiles for "${selectedProvider.id}" before re-login: ${message}. Re-login was not started because --force must remove cached profiles first.`,
        { cause: err },
      );
    }
    await refreshRunningGatewayAuthState(context.agentId, "logout", opts.runtime);
  }

  const { result, profiles, authRefresh, modelAccess, stagedRuntimePolicy } =
    await runProviderAuthMethod({
      ...opts,
      ...context,
      provider: selectedProvider,
      method: chosenMethod,
      prompter,
      existingProfiles,
      allowMissingReusedProfile: forceLogin,
      offerAccountName,
    });
  return {
    providerId: selectedProvider.id,
    methodId: chosenMethod.id,
    authRefresh,
    ...(stagedRuntimePolicy ? { stagedRuntimePolicy: true as const } : {}),
    ...(result.defaultModel ? { defaultModel: result.defaultModel } : {}),
    ...(modelAccess ? { modelAccess } : {}),
    profiles: profiles.map((profile) => ({
      profileId: profile.profileId,
      provider: profile.credential.provider,
      mode: profile.credential.type,
    })),
  };
}

export async function modelsAuthLoginCommand(
  opts: ModelsAuthLoginOptions,
  runtime: RuntimeEnv,
  surface: "cli" | "tui" = "cli",
) {
  if (!process.stdin.isTTY) {
    const agentFlag = resolvePasteTokenAgentFlag(opts.agent);
    throw new Error(
      `models auth login requires an interactive TTY. In automation, use ${formatCliCommand(`openclaw models auth paste-token --provider <provider>${agentFlag}`)} when token auth is available.`,
    );
  }

  const result = await runModelsAuthLoginFlow(
    { ...opts, runtime, prompter: createClackPrompter(process.stdout, opts.signal) },
    isSharedGatewayForCliLogin,
    surface === "cli",
  ).catch((error: unknown) => {
    const failure = readProviderAuthFailure(error);
    throw failure
      ? new Error(formatProviderAuthFailureForCli(failure.reason, failure.message, opts.provider), {
          cause: error,
        })
      : error;
  });
  if (opts.refreshAfterLogin && result.authRefresh !== "refreshed") {
    throw new ProviderCredentialsSavedError(
      "Sign-in was saved, but this session could not refresh its credentials. Restart the local TUI and retry your message.",
    );
  }
}
