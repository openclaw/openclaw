/**
 * Top-level `openclaw onboard` command entrypoint.
 *
 * It validates global setup flags, performs optional reset handling, and then
 * routes to interactive or non-interactive onboarding.
 */
import path from "node:path";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { formatCliCommand } from "../cli/command-format.js";
import { resolveGatewayPort } from "../config/config.js";
import { isConfigReadFailure } from "../config/io.invalid-config.js";
import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasConfiguredSecretInput, isValidEnvSecretRefId } from "../config/types.secrets.js";
import { formatErrorMessage } from "../infra/errors.js";
import { assertSupportedRuntime } from "../infra/runtime-guard.js";
import { resolveProviderMatch } from "../plugins/provider-auth-choice-helpers.js";
import {
  type ProviderAuthChoiceMetadata,
  resolveManifestProviderAuthChoices,
} from "../plugins/provider-auth-choices.js";
import { resolveProviderInstallCatalogEntries } from "../plugins/provider-install-catalog.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type { RuntimeEnv } from "../runtime.js";
import { defaultRuntime } from "../runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveUserPath } from "../utils.js";
import { t } from "../wizard/i18n/index.js";
import { withSetupMigrationTargetLock } from "../wizard/setup.migration-snapshot.js";
import { resolveLegacyOnboardAuthChoice } from "./auth-choice-legacy.js";
import { formatAuthChoiceChoicesForCli } from "./auth-choice-options.js";
import { GENERIC_PROVIDER_AUTH_CHOICES } from "./auth-choice-options.static.js";
import { resolveOnboardingSetupTarget } from "./onboard-agent-target.js";
import { DEFAULT_WORKSPACE, handleReset } from "./onboard-helpers.js";
import { hasInteractiveOnboardingTty } from "./onboard-interactive-runner.js";
import { inferAuthChoiceFromFlags } from "./onboard-non-interactive/local/auth-choice-inference.js";
import { applyNonInteractiveGatewayConfig } from "./onboard-non-interactive/local/gateway-config.js";
import {
  rejectOnboardingOption as rejectOption,
  validateOnboardingChoiceOptions,
} from "./onboard-options.js";
import { validateGatewayWebSocketUrl } from "./onboard-remote.js";
import type { OnboardOptions, ResetScope } from "./onboard-types.js";

const VALID_RESET_SCOPES = new Set<ResetScope>(["config", "config+creds+sessions", "full"]);

function validatePreflightOptions(opts: OnboardOptions, runtime: RuntimeEnv): boolean {
  const reject = (message: string) => rejectOption(opts, runtime, message);
  if (opts.mode !== undefined && opts.mode !== "local" && opts.mode !== "remote") {
    return reject(
      `Invalid --mode "${String(opts.mode)}". Use "local" or "remote", or run ${formatCliCommand("openclaw onboard")} for interactive setup.`,
    );
  }
  const remoteOnlyFlags = [
    opts.remoteUrl !== undefined ? "--remote-url" : undefined,
    opts.remoteToken !== undefined ? "--remote-token" : undefined,
    opts.remotePassword !== undefined ? "--remote-password" : undefined,
  ].filter((flag): flag is string => flag !== undefined);
  if (opts.nonInteractive && (opts.mode ?? "local") === "local" && remoteOnlyFlags.length > 0) {
    return reject(
      `${remoteOnlyFlags.join(" and ")} ${remoteOnlyFlags.length === 1 ? "requires" : "require"} --mode remote in non-interactive setup.`,
    );
  }
  for (const [flag, value] of [
    ["--remote-token", opts.remoteToken],
    ["--remote-password", opts.remotePassword],
  ] as const) {
    if (value !== undefined && !value.trim()) {
      return reject(`Invalid ${flag}: value cannot be empty.`);
    }
  }
  if (opts.remoteToken !== undefined && opts.remotePassword !== undefined) {
    return reject("Use either --remote-token or --remote-password, not both.");
  }
  if (opts.mode === "remote") {
    const localGatewayCredentials = [
      ["--gateway-password", opts.gatewayPassword, "--remote-password"],
      ["--gateway-token", opts.gatewayToken, "--remote-token"],
      [
        "--gateway-token-ref-env",
        opts.gatewayTokenRefEnv,
        "--remote-token with --secret-input-mode ref",
      ],
    ] as const;
    for (const [flag, value, remoteFlag] of localGatewayCredentials) {
      if (value !== undefined) {
        return reject(`${flag} configures local gateway auth. Use ${remoteFlag} in remote mode.`);
      }
    }
  }
  if (opts.nonInteractive && opts.secretInputMode === "ref") {
    const gatewayCredentials = [
      ["--gateway-password", opts.gatewayPassword, "OPENCLAW_GATEWAY_PASSWORD"],
      ["--remote-token", opts.remoteToken, "OPENCLAW_GATEWAY_TOKEN"],
      ["--remote-password", opts.remotePassword, "OPENCLAW_GATEWAY_PASSWORD"],
    ] as const;
    for (const [flag, value, envName] of gatewayCredentials) {
      if (value === undefined) {
        continue;
      }
      const envValue = process.env[envName]?.trim();
      if (!envValue) {
        return reject(
          `${flag} requires ${envName} to be set when --secret-input-mode ref is used.`,
        );
      }
      if (value.trim() !== envValue) {
        return reject(
          `${flag} does not match ${envName}. Set the environment variable to the same value or omit the flag.`,
        );
      }
    }
  }
  if (!validateOnboardingChoiceOptions(opts, runtime)) {
    return false;
  }
  if (opts.gatewayTokenRefEnv !== undefined) {
    const gatewayTokenRefEnv = opts.gatewayTokenRefEnv.trim();
    if (!isValidEnvSecretRefId(gatewayTokenRefEnv)) {
      return reject(
        "Invalid --gateway-token-ref-env. Use an environment variable name like OPENCLAW_GATEWAY_TOKEN.",
      );
    }
    if (opts.gatewayToken !== undefined) {
      return reject(
        "Use either --gateway-token or --gateway-token-ref-env, not both. Prefer --gateway-token-ref-env to avoid writing plaintext tokens.",
      );
    }
    if (!process.env[gatewayTokenRefEnv]?.trim()) {
      return reject(
        `Environment variable "${gatewayTokenRefEnv}" is missing or empty. Export it first, then rerun ${formatCliCommand("openclaw onboard")}.`,
      );
    }
  }
  if (opts.nonInteractive && opts.mode === "remote" && !opts.remoteUrl?.trim()) {
    return reject(
      `Missing --remote-url for remote mode. Example: ${formatCliCommand("openclaw onboard --non-interactive --accept-risk --mode remote --remote-url ws://127.0.0.1:3000")}.`,
    );
  }
  if (opts.nonInteractive && opts.mode === "remote" && opts.remoteUrl?.trim()) {
    const remoteUrlError = validateGatewayWebSocketUrl(opts.remoteUrl);
    if (remoteUrlError) {
      return reject(remoteUrlError);
    }
  }
  if (opts.importSource?.trim() === "") {
    return reject("Provide a source directory for --import-source or omit the flag.");
  }
  const requiresProvider =
    opts.importFrom !== undefined ||
    (opts.nonInteractive && (opts.flow === "import" || opts.importSource || opts.importSecrets));
  if (requiresProvider && !opts.importFrom?.trim()) {
    return reject(
      `--import-from is required for migration import. Run ${formatCliCommand("openclaw migrate list")} to choose a provider.`,
    );
  }
  return true;
}

async function validateResetAuthChoice(params: {
  opts: OnboardOptions;
  runtime: RuntimeEnv;
  baseConfig: OpenClawConfig;
  discoveryConfig: OpenClawConfig;
  workspaceDir: string;
  resetScope: ResetScope;
}): Promise<boolean> {
  const reject = (message: string) => rejectOption(params.opts, params.runtime, message);
  const inferredAuthChoice =
    params.opts.authChoice !== undefined ||
    params.opts.mode === "remote" ||
    (!params.opts.nonInteractive && !wantsClassicInteractiveSetup(params.opts))
      ? undefined
      : inferAuthChoiceFromFlags(params.opts, {
          config: params.baseConfig,
          workspaceDir: params.workspaceDir,
          env: process.env,
        });
  if (inferredAuthChoice && inferredAuthChoice.matches.length > 1) {
    return reject(
      [
        `Multiple ${params.opts.nonInteractive ? "API key" : "provider credential"} flags were provided for ${params.opts.nonInteractive ? "non-interactive" : "interactive"} setup.`,
        "Use a single provider flag or pass --auth-choice explicitly.",
        `Flags: ${inferredAuthChoice.matches.map((match) => match.label).join(", ")}`,
      ].join("\n"),
    );
  }
  if (!params.opts.nonInteractive && inferredAuthChoice) {
    return true;
  }
  const authChoice = params.opts.authChoice ?? inferredAuthChoice?.choice;
  if (authChoice === undefined) {
    return true;
  }
  const availableChoices = new Set(
    formatAuthChoiceChoicesForCli({
      config: params.baseConfig,
      workspaceDir: params.workspaceDir,
      env: process.env,
    }).split("|"),
  );
  if (!availableChoices.has(authChoice)) {
    return reject(
      `Auth choice "${authChoice}" was not matched to a provider setup flow. Run ${formatCliCommand("openclaw onboard")} to choose interactively.`,
    );
  }
  const providerLookup = {
    config: params.baseConfig,
    workspaceDir: params.workspaceDir,
    env: process.env,
    includeUntrustedWorkspacePlugins: false,
  };
  const providerAuthChoices: Array<ProviderAuthChoiceMetadata & { providerAliases?: string[] }> = [
    ...resolveManifestProviderAuthChoices(providerLookup),
    ...resolveProviderInstallCatalogEntries(providerLookup),
  ];
  const isGenericProviderChoice = GENERIC_PROVIDER_AUTH_CHOICES.includes(authChoice);
  const normalizedTokenProvider = normalizeOptionalLowercaseString(params.opts.tokenProvider);
  const inferredOptionKey = inferredAuthChoice?.matches[0]?.optionKey;
  const providerAuthChoice = isGenericProviderChoice
    ? providerAuthChoices.find((choice) => {
        const providerMatches = normalizedTokenProvider
          ? normalizeOptionalLowercaseString(choice.providerId) === normalizedTokenProvider ||
            choice.providerAliases?.some(
              (alias) => normalizeOptionalLowercaseString(alias) === normalizedTokenProvider,
            )
          : inferredOptionKey !== undefined && choice.optionKey === inferredOptionKey;
        const methodId = choice.methodId.toLowerCase();
        const supportsAuthKind =
          authChoice === "apiKey"
            ? methodId.includes("api") && methodId.includes("key")
            : authChoice === "setup-token"
              ? methodId === "setup-token"
              : methodId.includes("token");
        return providerMatches && supportsAuthKind;
      })
    : providerAuthChoices.find((choice) => choice.choiceId === authChoice);
  if (
    params.opts.nonInteractive &&
    isGenericProviderChoice &&
    !normalizedTokenProvider &&
    !inferredOptionKey
  ) {
    return reject(
      `Auth choice "${authChoice}" requires --token-provider in non-interactive setup.`,
    );
  }
  if (
    params.opts.nonInteractive &&
    (authChoice === "token" || authChoice === "setup-token") &&
    !params.opts.token?.trim()
  ) {
    return reject(`Auth choice "${authChoice}" requires --token in non-interactive setup.`);
  }
  if (params.opts.nonInteractive && isGenericProviderChoice && !providerAuthChoice) {
    return reject(
      `Auth choice "${authChoice}" was not matched to provider "${params.opts.tokenProvider?.trim()}".`,
    );
  }
  if (!params.opts.nonInteractive || authChoice === "skip") {
    return true;
  }
  const { resolveNonInteractiveApiKey: resolveNonInteractiveCredential } =
    await import("./onboard-non-interactive/api-keys.js");
  const target = resolveOnboardingSetupTarget(
    params.baseConfig,
    params.opts.agentName || params.opts.team
      ? {
          name: params.opts.agentName ?? "coordinator",
          workspaceDir: params.opts.team
            ? path.join(
                params.workspaceDir,
                normalizeAgentId(params.opts.agentName ?? "coordinator"),
              )
            : params.workspaceDir,
        }
      : undefined,
  );
  if (authChoice === "custom-api-key") {
    const {
      applyCustomApiConfig,
      CustomApiError,
      parseNonInteractiveCustomApiFlags,
      resolveCustomProviderId,
      resolveCustomProviderNoAuth,
      resolveNonInteractiveCustomApiModelIds,
    } = await import("./onboard-custom-config.js");
    try {
      const custom = parseNonInteractiveCustomApiFlags({
        baseUrl: params.opts.customBaseUrl,
        modelId: params.opts.customModelId,
        compatibility: params.opts.customCompatibility,
        apiKey: params.opts.customApiKey,
        noAuth: params.opts.customNoAuth,
        providerId: params.opts.customProviderId,
        supportsImageInput: params.opts.customImageInput,
      });
      const customProviderId = resolveCustomProviderId({
        config: params.discoveryConfig,
        baseUrl: custom.baseUrl,
        providerId: custom.providerId,
      }).providerId;
      const configuredKey = params.discoveryConfig.models?.providers?.[customProviderId]?.apiKey;
      const noAuth = resolveCustomProviderNoAuth({
        ...custom,
        config: params.discoveryConfig,
        providerId: customProviderId,
        apiKey: custom.apiKey ?? process.env.CUSTOM_API_KEY?.trim(),
      });
      const customCredential = noAuth
        ? undefined
        : await resolveNonInteractiveCredential({
            provider: customProviderId,
            cfg: params.baseConfig,
            flagValue: params.opts.customApiKey,
            flagName: "--custom-api-key",
            envVar: "CUSTOM_API_KEY",
            runtime: params.runtime,
            agentDir: target.agentDir,
            workspaceDir: params.workspaceDir,
            allowProfile:
              params.resetScope === "config" && !hasConfiguredSecretInput(configuredKey),
            required: false,
            secretInputMode: params.opts.secretInputMode,
            json: params.opts.json,
          });
      if (params.opts.customApiKey?.trim() && !customCredential) {
        return false;
      }
      if (
        !custom.modelId &&
        !noAuth &&
        !customCredential &&
        hasConfiguredSecretInput(configuredKey)
      ) {
        return reject(
          "Reset would remove the configured discovery credential. Pass --custom-api-key or rerun without --reset.",
        );
      }
      const modelIds = await resolveNonInteractiveCustomApiModelIds({
        ...custom,
        config: params.discoveryConfig,
        noAuth,
        apiKey: customCredential?.key,
        agentDir: target.agentDir,
      });
      applyCustomApiConfig({
        ...custom,
        modelId: modelIds[0] ?? "",
        config: params.baseConfig,
        noAuth,
        apiKey: customCredential?.key,
      });
      if (noAuth) {
        params.opts.customNoAuth = true;
      }
      params.opts.customModelIds = modelIds;
      params.opts.customProviderId = customProviderId;
    } catch (error) {
      const message =
        error instanceof CustomApiError &&
        (error.code === "missing_required" ||
          error.code === "invalid_compatibility" ||
          error.code === "no_auth_conflict" ||
          error.code === "no_auth_unsupported")
          ? error.message
          : `Invalid custom provider config: ${formatErrorMessage(error)}`;
      return reject(message);
    }
  } else {
    const runtimeProvider = providerAuthChoice
      ? resolveProviderMatch(
          (await import("../plugins/provider-auth-choice.runtime.js")).resolvePluginProviders({
            config: params.baseConfig,
            workspaceDir: params.workspaceDir,
            mode: "setup",
            includeUntrustedWorkspacePlugins: false,
            providerRefs: [providerAuthChoice.providerId],
            activate: true,
          }),
          providerAuthChoice.providerId,
        )
      : null;
    const runtimeMethod = runtimeProvider?.auth.find(
      (method) =>
        method.id === providerAuthChoice?.methodId ||
        method.wizard?.choiceId === providerAuthChoice?.choiceId,
    );
    if (!runtimeMethod?.runNonInteractive || !runtimeMethod.validateNonInteractive) {
      const reason = !runtimeMethod
        ? "provider unavailable"
        : !runtimeMethod.runNonInteractive
          ? "non-interactive setup unsupported"
          : "reset validation unavailable";
      return reject(
        `Auth choice "${authChoice}" cannot be safely preflighted with --reset (${reason}). Choose a provider method that supports non-interactive reset validation, or run setup without --reset.`,
      );
    }
    const valid = await runtimeMethod.validateNonInteractive({
      authChoice,
      config: params.baseConfig,
      baseConfig: params.baseConfig,
      opts: params.opts,
      runtime: params.runtime,
      agentDir: target.agentDir,
      workspaceDir: params.workspaceDir,
      resolveApiKey: async (input) =>
        await resolveNonInteractiveCredential({
          ...input,
          cfg: params.baseConfig,
          runtime: params.runtime,
          agentDir: target.agentDir,
          workspaceDir: params.workspaceDir,
          allowProfile: input.allowProfile === false ? false : params.resetScope === "config",
          secretInputMode: params.opts.secretInputMode,
          json: params.opts.json,
        }),
    });
    if (!valid) {
      return false;
    }
  }
  return true;
}

/**
 * Interactive onboarding defaults to guided setup. Any explicit
 * setup flag beyond this allowlist keeps the classic wizard — those flags are
 * a public automation contract and guided setup does not honor them.
 * Most false booleans mean "not passed" because the command layer normalizes
 * them with Boolean(). False-valued explicit choices preserve undefined when
 * omitted, so daemon, Tailscale-reset, and custom-model input overrides are
 * special-cased. `--modern` never reaches this dispatch; the command layer
 * routes it through the inference-gated OpenClaw.
 */
const GUIDED_SAFE_ONBOARD_KEYS = new Set([
  "workspace",
  "acceptRisk",
  "reset",
  "resetScope",
  "nonInteractive",
  "agentName",
  "team",
  "tui",
  "skipUi",
  "suppressGatewayTokenOutput",
]);

function wantsClassicInteractiveSetup(opts: OnboardOptions): boolean {
  if (opts.classic === true) {
    return true;
  }
  if (opts.installDaemon !== undefined || opts.customImageInput !== undefined) {
    return true;
  }
  return Object.entries(opts).some(
    ([key, value]) => !GUIDED_SAFE_ONBOARD_KEYS.has(key) && value !== undefined && value !== false,
  );
}

export async function setupWizardCommand(
  opts: OnboardOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  await assertSupportedRuntime(runtime);
  const { authChoice: normalizedAuthChoice, deprecated } = resolveLegacyOnboardAuthChoice(
    opts.authChoice,
    { env: process.env },
  );
  if (opts.nonInteractive && deprecated) {
    // Non-interactive output must be deterministic; reject deprecated aliases
    // instead of printing prompts or compatibility guidance mid-flow.
    rejectOption(opts, runtime, deprecated.nonInteractiveError);
    return;
  }
  if (deprecated) {
    runtime.log(deprecated.message);
  }
  const flow = opts.flow === "manual" ? ("advanced" as const) : opts.flow;
  const normalizedOpts =
    normalizedAuthChoice === opts.authChoice && flow === opts.flow
      ? opts
      : { ...opts, authChoice: normalizedAuthChoice, flow };
  const reject = (message: string) => rejectOption(normalizedOpts, runtime, message);
  if (normalizedOpts.agentName !== undefined) {
    const { validateFirstOnboardingAgentName } = await import("./onboard-agent.js");
    const error = validateFirstOnboardingAgentName(normalizedOpts.agentName);
    if (error) {
      reject(`Invalid --agent-name: ${error}`);
      return;
    }
  }
  if (!validatePreflightOptions(normalizedOpts, runtime)) {
    return;
  }
  if (normalizedOpts.workspace?.trim()) {
    const { validateSetupWorkspacePath } = await import("../wizard/setup.workspace.js");
    const error = validateSetupWorkspacePath(normalizedOpts.workspace.trim());
    if (error) {
      reject(`Invalid --workspace: ${error}`);
      return;
    }
  }
  if (
    normalizedOpts.team &&
    (normalizedOpts.mode === "remote" ||
      normalizedOpts.importFrom ||
      normalizedOpts.importSource ||
      normalizedOpts.flow === "import" ||
      (!normalizedOpts.nonInteractive && wantsClassicInteractiveSetup(normalizedOpts)))
  ) {
    reject(
      "--team supports local guided or non-interactive onboarding. Remove classic, remote, or import options.",
    );
    return;
  }
  if (normalizedOpts.classic && normalizedOpts.nonInteractive) {
    reject(
      "--classic cannot be combined with --non-interactive. Remove --non-interactive to open the classic wizard, or remove --classic for automated setup.",
    );
    return;
  }
  if (normalizedOpts.tui && normalizedOpts.nonInteractive) {
    reject(
      "--tui cannot be combined with --non-interactive. Remove --tui for automation, or remove --non-interactive to open the terminal hatch.",
    );
    return;
  }
  if (
    normalizedOpts.secretInputMode &&
    normalizedOpts.secretInputMode !== "plaintext" && // pragma: allowlist secret
    normalizedOpts.secretInputMode !== "ref" // pragma: allowlist secret
  ) {
    reject(
      `Invalid --secret-input-mode. Use "plaintext" or "ref", or run ${formatCliCommand("openclaw onboard")} for the interactive setup.`,
    );
    return;
  }

  if (
    normalizedOpts.resetScope !== undefined &&
    !VALID_RESET_SCOPES.has(normalizedOpts.resetScope)
  ) {
    reject(
      `Invalid --reset-scope. Use "config", "config+creds+sessions", or "full". Run ${formatCliCommand("openclaw onboard --reset --reset-scope config")} for a config-only reset.`,
    );
    return;
  }
  if (normalizedOpts.resetScope && !normalizedOpts.reset) {
    reject(
      `--reset-scope requires --reset. Re-run with ${formatCliCommand(`openclaw onboard --reset --reset-scope ${normalizedOpts.resetScope}`)}.`,
    );
    return;
  }

  if (normalizedOpts.nonInteractive && normalizedOpts.acceptRisk !== true) {
    // Non-interactive setup can write credentials and daemon config without a
    // prompt, so the operator must acknowledge the security docs explicitly.
    reject(
      [
        "Non-interactive setup requires explicit risk acknowledgement.",
        "Read: https://docs.openclaw.ai/security",
        `Re-run with: ${formatCliCommand("openclaw onboard --non-interactive --accept-risk ...")}`,
      ].join("\n"),
    );
    return;
  }

  if (!normalizedOpts.nonInteractive && !hasInteractiveOnboardingTty()) {
    // Reset is destructive, so prove the selected interactive surface can run
    // before reading or moving any operator state.
    reject(t("wizard.guided.ttyRequired"));
    return;
  }

  if (process.platform === "win32") {
    runtime.log(
      [
        "Windows detected - OpenClaw runs great on WSL2!",
        "Native Windows might be trickier.",
        "Quick setup: wsl --install (one command, one reboot)",
        "Guide: https://docs.openclaw.ai/windows",
      ].join("\n"),
    );
  }

  // Fail before setup writes or --reset moves profile state to Trash.
  if (
    normalizedOpts.nonInteractive &&
    (normalizedOpts.mode ?? "local") === "local" &&
    normalizedOpts.installDaemon === true &&
    process.platform === "linux"
  ) {
    const { isSystemdUserServiceAvailable } = await import("../daemon/systemd.js");
    if (!(await isSystemdUserServiceAvailable())) {
      reject(
        "Cannot install the Gateway service: systemd user services are unavailable. " +
          "Rerun with --skip-daemon for setup without a background service, " +
          "or retry from a working user-systemd session.",
      );
      return;
    }
  }

  let foregroundGateway: Promise<void> | undefined;
  const runSetup = normalizedOpts.nonInteractive
    ? (await import("./onboard-non-interactive.js")).runNonInteractiveSetup
    : wantsClassicInteractiveSetup(normalizedOpts)
      ? (await import("./onboard-interactive.js")).runInteractiveSetup
      : async (setupOpts: OnboardOptions, setupRuntime: RuntimeEnv) => {
          const { runGuidedOnboarding } = await import("./onboard-guided.js");
          const ready = createDeferredCore();
          const guided = runGuidedOnboarding(setupOpts, setupRuntime, {
            onForegroundGatewayReady: () => {
              foregroundGateway = guided;
              ready.resolve();
              return setupFinished;
            },
          });
          await Promise.race([guided, ready.promise]);
        };

  const runSetupAfterOptionalReset = async () => {
    if (normalizedOpts.reset) {
      const [{ readConfigSnapshotBeforeEngineSelection }, { resolveDatabaseFamilyEngines }] =
        await Promise.all([
          import("./config-preflight-snapshot.js"),
          import("../infra/database-engine/registry.js"),
        ]);
      const snapshot = await readConfigSnapshotBeforeEngineSelection(process.env, {
        isolateEnv: false,
      });
      const resetScope: ResetScope = normalizedOpts.resetScope ?? "config+creds+sessions";
      if (
        isConfigReadFailure(snapshot) ||
        snapshot.issues.some((issue) => issue.errorCode === "CONFIG_SOURCE_INVALID")
      ) {
        reject(
          "Cannot determine the source database from an unreadable config. Repair the config before using onboard --reset. For a file-only reset without onboarding, use openclaw reset --scope config.",
        );
        return;
      }
      if (Object.values(resolveDatabaseFamilyEngines(snapshot.config)).includes("postgres")) {
        reject(
          "Onboarding reset retains database state and cannot discard its PostgreSQL routing. Rerun without --reset, or use openclaw database port --to sqlite before resetting.",
        );
        return;
      }
      const baseConfig = snapshot.sourceConfig ?? (snapshot.valid ? snapshot.config : {});
      // Every reset scope removes the config file. Validate setup against the
      // empty config and requested/default workspace that dispatch will see.
      const setupBaseConfig: OpenClawConfig = {};
      const setupWorkspaceDir = resolveUserPath(normalizedOpts.workspace ?? DEFAULT_WORKSPACE);
      const configuredWorkspace: unknown =
        normalizedOpts.workspace ?? baseConfig.agents?.defaults?.workspace;
      if (
        resetScope === "full" &&
        configuredWorkspace !== undefined &&
        (typeof configuredWorkspace !== "string" || !configuredWorkspace.trim())
      ) {
        reject(
          "Configured workspace is invalid. Pass --workspace with the workspace to remove, or use a narrower --reset-scope.",
        );
        return;
      }
      // Non-full scopes never touch the workspace, so the fallback is only an
      // inert handleReset argument when an invalid config contains bad data.
      const workspaceDir = resolveUserPath(
        typeof configuredWorkspace === "string" && configuredWorkspace.trim()
          ? configuredWorkspace
          : DEFAULT_WORKSPACE,
      );
      if (
        !(await validateResetAuthChoice({
          opts: normalizedOpts,
          runtime,
          baseConfig: setupBaseConfig,
          discoveryConfig: baseConfig,
          workspaceDir: setupWorkspaceDir,
          resetScope,
        }))
      ) {
        return;
      }
      if (
        normalizedOpts.nonInteractive &&
        (normalizedOpts.mode ?? "local") !== "remote" &&
        !(await applyNonInteractiveGatewayConfig({
          nextConfig: setupBaseConfig,
          opts: normalizedOpts,
          runtime,
          defaultPort: resolveGatewayPort(setupBaseConfig),
        }))
      ) {
        return;
      }
      if (
        normalizedOpts.importFrom ||
        normalizedOpts.importSource ||
        normalizedOpts.importSecrets ||
        normalizedOpts.flow === "import"
      ) {
        reject(
          "Migration import cannot be combined with --reset because provider input must be planned before any state is removed. Run the import without --reset.",
        );
        return;
      }
      // Reset is deliberately the final pre-dispatch step: no rejectable option
      // checks may run after user state has moved to Trash.
      await handleReset(resetScope, workspaceDir, runtime);
      // Reset retains SQLite state; select it from the fresh config before setup resumes.
      const { prepareCliDatabaseEngine } = await import("../cli/database-engine-selection.js");
      await prepareCliDatabaseEngine(["node", "openclaw", "onboard"]);
    }

    await runSetup(normalizedOpts, runtime);
  };
  const setupFinished: Promise<void> = withSetupMigrationTargetLock(
    resolveStateDir(),
    runSetupAfterOptionalReset,
  );
  try {
    await setupFinished;
  } finally {
    await foregroundGateway;
  }
}
