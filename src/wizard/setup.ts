import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { gatewayCredentialScope } from "../../packages/gateway-client/src/gateway-origin-scope.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatCliCommand } from "../cli/command-format.js";
import { resolveOnboardingSetupTarget } from "../commands/onboard-agent-target.js";
import * as firstAgentOnboarding from "../commands/onboard-first-agent.js";
import type { OnboardMode, OnboardOptions } from "../commands/onboard-types.js";
import type { requestOnboardingWelcome } from "../commands/onboard-welcome.js";
import { hasResolvedRosterBeforeMigrations } from "../config/agent-roster-provenance.js";
import { ConfigMutationConflictError } from "../config/config.js";
import { resolveAgentModelPrimaryValue } from "../config/model-input.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { preserveGatewaySshRemotePort } from "../gateway/connection-details.js";
import { resolveGatewayProbeAuthSafeWithSecretInputs } from "../gateway/probe-auth.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  buildPluginCompatibilitySnapshotNotices,
  formatPluginCompatibilityNotice,
} from "../plugins/status.js";
import type { RuntimeEnv } from "../runtime.js";
import { defaultRuntime } from "../runtime.js";
import { resolveUserPath } from "../utils.js";
import { desktopPrompter } from "./desktop-prompter.js";
import { t } from "./i18n/index.js";
import { runWizardWithPromptNavigation } from "./navigation-prompter.js";
import type { WizardPrompter } from "./prompts.js";
import { completeSetupModelAuth } from "./setup.inference-verification.js";
import {
  detectSetupMigrationSources,
  listSetupMigrationOptions,
  runSetupMigrationImport,
} from "./setup.migration-import.js";
import {
  SetupMigrationFreshnessError,
  SetupMigrationTargetChangedError,
} from "./setup.migration-snapshot.js";
import { runSetupModelAuthStep, type SetupModelAuthCandidate } from "./setup.model-auth.js";
import { resolveSetupSecretInputString } from "./setup.secret-input.js";
import {
  hasQuickstartGatewayOverrides,
  formatQuickstartGatewaySummary,
  readSetupConfigFileSnapshot,
  readSetupConfigAuthority,
  readValidSetupConfigFile,
  requireRiskAcknowledgement,
  requestTelemetryConsent,
  resolveQuickstartGatewayDefaults,
  writeWizardConfigFile,
  createWizardInferenceConfigTarget,
  type WizardConfigWriteOptions,
} from "./setup.shared.js";
import type { QuickstartGatewayDefaults, WizardFlow } from "./setup.types.js";
import { resolveSetupWorkspaceSelection, validateSetupWorkspacePath } from "./setup.workspace.js";

type SetupFlowChoice = WizardFlow | "import" | "keep-model";

export async function runSetupWizard(
  opts: OnboardOptions,
  runtimeInput: RuntimeEnv | undefined,
  prompter: WizardPrompter,
  requestWelcome?: typeof requestOnboardingWelcome,
) {
  await runWizardWithPromptNavigation(
    prompter,
    async (navigationPrompter) =>
      await runSetupWizardOnce(opts, runtimeInput, navigationPrompter, requestWelcome),
  );
}

async function runSetupWizardOnce(
  initialOpts: OnboardOptions,
  runtimeInput: RuntimeEnv | undefined,
  prompter: WizardPrompter,
  requestWelcome?: typeof requestOnboardingWelcome,
) {
  let opts = initialOpts;
  const runtime = runtimeInput ?? defaultRuntime;
  const onboardHelpers = await import("../commands/onboard-helpers.js");
  await onboardHelpers.printWizardHeader(runtime);
  await prompter.intro(t("wizard.setup.intro"));

  const initialAuthority = await readSetupConfigAuthority();
  const snapshot = initialAuthority.snapshot;
  let assertConfigCurrent = initialAuthority.assertCurrent;
  let currentSetupSnapshot = snapshot;
  let baseConfig: OpenClawConfig = snapshot.valid
    ? (snapshot.runtimeConfig ?? snapshot.config)
    : {};
  let setupConfigMergeBase = structuredClone(baseConfig);
  baseConfig = await requireRiskAcknowledgement({ opts, prompter, config: baseConfig });
  const commitSetupConfigFile = async (
    config: OpenClawConfig,
    optsLocal: WizardConfigWriteOptions = {},
  ) => {
    const committed = await writeWizardConfigFile(config, {
      ...optsLocal,
      mergeBase: setupConfigMergeBase,
    });
    setupConfigMergeBase = structuredClone(committed.nextConfig);
    return committed;
  };

  if (snapshot.exists && !snapshot.valid) {
    await prompter.note(
      onboardHelpers.summarizeExistingConfig(baseConfig),
      t("wizard.setup.invalidConfigTitle"),
    );
    if (snapshot.issues.length > 0) {
      await prompter.note(
        [
          ...snapshot.issues.map((iss) => terminalText`- ${iss.path}: ${iss.message}`),
          "",
          "Docs: https://docs.openclaw.ai/gateway/configuration",
        ].join("\n"),
        "Config issues",
      );
    }
    await prompter.outro(
      `Config invalid. Run \`${formatCliCommand("openclaw doctor --fix")}\` to apply supported repairs, then re-run setup.`,
    );
    runtime.exit(1);
    return;
  }

  baseConfig = await requestTelemetryConsent({ opts, prompter, config: baseConfig });

  const compatibilityNotices = snapshot.valid
    ? buildPluginCompatibilitySnapshotNotices({ config: baseConfig })
    : [];
  if (compatibilityNotices.length > 0) {
    await prompter.note(
      [
        `Detected ${compatibilityNotices.length} plugin compatibility notice${compatibilityNotices.length === 1 ? "" : "s"} in the current config.`,
        ...compatibilityNotices
          .slice(0, 4)
          .map((notice) => `- ${formatPluginCompatibilityNotice(notice)}`),
        ...(compatibilityNotices.length > 4
          ? [`- ... +${compatibilityNotices.length - 4} more`]
          : []),
        "",
        `Review: ${formatCliCommand("openclaw doctor")}`,
        `Inspect: ${formatCliCommand("openclaw plugins inspect --all")}`,
      ].join("\n"),
      t("wizard.setup.pluginCompatibilityTitle"),
    );
  }

  const quickstartHint = t("wizard.setup.flowQuickstartHint", {
    command: formatCliCommand("openclaw configure"),
  });
  const manualHint = t("wizard.setup.flowAdvancedHint");
  const hasExistingModelConfig =
    resolveAgentModelPrimaryValue(baseConfig.agents?.defaults?.model) !== undefined;
  const migrationDiscovery = await detectSetupMigrationSources({ config: baseConfig, runtime });
  const migrationOptions = await listSetupMigrationOptions({
    baseConfig,
    ...migrationDiscovery,
  });
  const explicitFlowRaw = opts.flow?.trim();
  const normalizedExplicitFlow = explicitFlowRaw === "manual" ? "advanced" : explicitFlowRaw;
  if (
    normalizedExplicitFlow &&
    normalizedExplicitFlow !== "quickstart" &&
    normalizedExplicitFlow !== "advanced" &&
    normalizedExplicitFlow !== "import"
  ) {
    runtime.error(
      "Invalid --flow. Use quickstart, manual, advanced, or import. Example: openclaw onboard --flow quickstart",
    );
    runtime.exit(1);
    return;
  }
  const explicitFlow: SetupFlowChoice | undefined =
    normalizedExplicitFlow === "quickstart" ||
    normalizedExplicitFlow === "advanced" ||
    normalizedExplicitFlow === "import"
      ? normalizedExplicitFlow
      : undefined;
  const keepModelOption = hasExistingModelConfig
    ? {
        value: "keep-model" as const,
        label: t("wizard.setup.flowKeepModel"),
        hint: t("wizard.setup.flowKeepModelHint"),
      }
    : undefined;
  const importIntent = Boolean(
    opts.importFrom?.trim() || opts.importSource?.trim() || opts.importSecrets,
  );
  const promptSetupFlow = async (): Promise<SetupFlowChoice> =>
    await prompter.select({
      message: t("wizard.setup.setupMode"),
      options: [
        ...(keepModelOption ? [keepModelOption] : []),
        { value: "quickstart", label: t("wizard.setup.flowQuickstart"), hint: quickstartHint },
        { value: "advanced", label: t("wizard.setup.flowAdvanced"), hint: manualHint },
        ...(migrationOptions.length > 0
          ? [{ value: "import" as const, label: t("wizard.migration.importFromAnotherAgent") }]
          : []),
      ],
      initialValue: hasExistingModelConfig ? "keep-model" : "quickstart",
    });
  const normalizeSetupFlow = async (choice: SetupFlowChoice) => {
    const keepExistingModelConfig = choice === "keep-model";
    let flow = keepExistingModelConfig ? "quickstart" : choice;
    if (opts.mode === "remote" && flow === "quickstart") {
      await prompter.note(t("wizard.setup.quickstartOnlyLocal"), t("wizard.setup.quickstartTitle"));
      flow = "advanced";
    }
    return { flow, keepExistingModelConfig };
  };
  const flowFromPrompt = explicitFlow === undefined && !importIntent;
  let { flow, keepExistingModelConfig } = await normalizeSetupFlow(
    explicitFlow ?? (importIntent ? "import" : await promptSetupFlow()),
  );

  if (snapshot.exists && !keepExistingModelConfig) {
    await prompter.note(
      onboardHelpers.summarizeExistingConfig(baseConfig),
      t("wizard.setup.existingConfigTitle"),
    );
  }

  let usedImportFlow = false;
  let acknowledgeMigrationPromotion: (() => Promise<void>) | undefined;
  let importedInferenceVerified = false;
  while (opts.importFrom || flow === "import") {
    let migrationOutcome: Awaited<ReturnType<typeof runSetupMigrationImport>>;
    try {
      migrationOutcome = await runSetupMigrationImport({
        opts: { ...opts },
        baseConfig,
        ...migrationDiscovery,
        prompter,
        runtime,
        readConfigFile: readValidSetupConfigFile,
        async commitConfigFile(cfg, expectedConfig) {
          const latest = await readSetupConfigFileSnapshot();
          if (!latest.valid) {
            throw new Error(
              "Migration target config became invalid. Run `openclaw doctor --fix` to apply supported repairs.",
            );
          }
          const latestConfig = latest.exists ? (latest.sourceConfig ?? latest.config) : {};
          if (!isDeepStrictEqual(latestConfig, expectedConfig)) {
            throw new ConfigMutationConflictError("config changed during migration promotion");
          }
          return (
            await writeWizardConfigFile(cfg, {
              allowConfigSizeDrop: true,
              baseSnapshot: latest,
              ...(latest.hash !== undefined ? { baseHash: latest.hash } : {}),
            })
          ).nextConfig;
        },
        allowProviderBack: flowFromPrompt,
        continueOnboarding: true,
      });
      if (migrationOutcome.kind === "back") {
        ({ flow, keepExistingModelConfig } = await normalizeSetupFlow(await promptSetupFlow()));
        continue;
      }
    } catch (error) {
      const canReturnToSetupMode =
        error instanceof SetupMigrationFreshnessError ||
        error instanceof SetupMigrationTargetChangedError;
      if (!canReturnToSetupMode || !flowFromPrompt) {
        throw error;
      }
      await prompter.note(formatErrorMessage(error), t("wizard.setup.existingConfigTitle"));
      ({ flow, keepExistingModelConfig } = await normalizeSetupFlow(await promptSetupFlow()));
      continue;
    }
    usedImportFlow = true;
    acknowledgeMigrationPromotion = migrationOutcome.acknowledgePromotion;
    const migratedAuthority = await readSetupConfigAuthority();
    const migratedSnapshot = migratedAuthority.snapshot;
    if (!migratedSnapshot.valid) {
      throw new Error(
        "Migration produced an invalid OpenClaw config. Run `openclaw doctor --fix` to apply supported repairs.",
      );
    }
    currentSetupSnapshot = migratedSnapshot;
    assertConfigCurrent = migratedAuthority.assertCurrent;
    baseConfig = migratedSnapshot.runtimeConfig ?? migratedSnapshot.config;
    setupConfigMergeBase = structuredClone(baseConfig);
    const importedModelRef = resolveAgentModelPrimaryValue(baseConfig.agents?.defaults?.model);
    importedInferenceVerified =
      migrationOutcome.kind === "verified-inference" &&
      importedModelRef === migrationOutcome.modelRef;
    keepExistingModelConfig = importedInferenceVerified;
    flow = "quickstart";
    break;
  }
  const hasAuthoredRoster = hasResolvedRosterBeforeMigrations(currentSetupSnapshot);
  if (usedImportFlow && hasAuthoredRoster && opts.agentName !== undefined) {
    runtime.error(
      "--agent-name cannot be combined with an import that supplies an agent roster. Remove --agent-name or choose an import without agents.",
    );
    runtime.exit(1);
    return;
  }
  const wizardFlow: WizardFlow = flow === "advanced" ? "advanced" : "quickstart";
  const hasExplicitQuickstartGatewayOverrides =
    wizardFlow === "quickstart" && hasQuickstartGatewayOverrides(opts);

  const quickstartGateway: QuickstartGatewayDefaults = resolveQuickstartGatewayDefaults(
    baseConfig,
    opts,
  );

  if (flow === "quickstart") {
    await prompter.note(
      formatQuickstartGatewaySummary(
        quickstartGateway,
        quickstartGateway.hasExisting && !hasExplicitQuickstartGatewayOverrides,
        opts.gatewayBindDisplay,
      ),
      "QuickStart",
    );
  }

  const localPort = quickstartGateway.port;
  const localUrl = `ws://127.0.0.1:${localPort}`;
  const resolveLocalProbeSecret = async (
    key: "token" | "password",
    fallback: string | undefined,
  ) => {
    const field = `gateway.auth.${key}`;
    try {
      return (
        (await resolveSetupSecretInputString({
          config: baseConfig,
          value: quickstartGateway[key],
          path: field,
          env: process.env,
        })) || fallback
      );
    } catch (error) {
      await prompter.note(
        [t("wizard.setup.secretRefProbeFailed", { field }), formatErrorMessage(error)].join("\n"),
        t("wizard.gateway.auth"),
      );
      return fallback;
    }
  };
  const localGatewayToken = await resolveLocalProbeSecret(
    "token",
    process.env.OPENCLAW_GATEWAY_TOKEN,
  );
  const localGatewayPassword = await resolveLocalProbeSecret(
    "password",
    process.env.OPENCLAW_GATEWAY_PASSWORD,
  );

  const localProbe = await onboardHelpers.probeGatewayReachable({
    url: localUrl,
    token: localGatewayToken,
    password: localGatewayPassword,
  });
  const storedRemoteUrl = normalizeOptionalString(baseConfig.gateway?.remote?.url);
  const optionRemoteUrl = normalizeOptionalString(opts.remoteUrl);
  const optionRemoteToken = normalizeOptionalString(opts.remoteToken);
  const optionRemotePassword = normalizeOptionalString(opts.remotePassword);
  const remoteUrlChanged =
    opts.remoteUrl !== undefined &&
    gatewayCredentialScope(optionRemoteUrl ?? "") !== gatewayCredentialScope(storedRemoteUrl ?? "");
  const remoteSeedConfig: OpenClawConfig =
    opts.remoteUrl === undefined &&
    opts.remoteToken === undefined &&
    opts.remotePassword === undefined
      ? baseConfig
      : {
          ...baseConfig,
          gateway: {
            ...baseConfig.gateway,
            remote: {
              ...baseConfig.gateway?.remote,
              ...(!remoteUrlChanged && opts.remoteUrl !== undefined
                ? preserveGatewaySshRemotePort(baseConfig, optionRemoteUrl, storedRemoteUrl)
                : {}),
              ...(opts.remoteUrl !== undefined ? { url: optionRemoteUrl } : {}),
              ...(opts.remoteToken !== undefined
                ? { token: optionRemoteToken }
                : opts.remotePassword !== undefined || remoteUrlChanged
                  ? { token: undefined }
                  : {}),
              ...(opts.remotePassword !== undefined
                ? { password: optionRemotePassword }
                : opts.remoteToken !== undefined || remoteUrlChanged
                  ? { password: undefined }
                  : {}),
            },
          },
        };
  const seededRemoteUrl = remoteSeedConfig.gateway?.remote?.url?.trim() ?? "";
  const remoteOnboard = seededRemoteUrl ? await import("../commands/onboard-remote.js") : null;
  const remoteUrl =
    seededRemoteUrl && remoteOnboard?.validateGatewayWebSocketUrl(seededRemoteUrl) === undefined
      ? seededRemoteUrl
      : "";
  const remoteProbeAuth = remoteUrl
    ? await resolveGatewayProbeAuthSafeWithSecretInputs({
        cfg: remoteSeedConfig,
        env: process.env,
        mode: "remote",
        explicitAuth: { token: optionRemoteToken, password: optionRemotePassword },
        ...(remoteUrlChanged
          ? { urlOverride: optionRemoteUrl, urlOverrideSource: "cli" as const }
          : {}),
      })
    : null;
  if (remoteProbeAuth?.warning) {
    await prompter.note(
      ["Could not resolve remote gateway SecretRef for setup check.", remoteProbeAuth.warning].join(
        "\n",
      ),
      "Gateway auth",
    );
  }
  const remoteProbe = remoteUrl
    ? await onboardHelpers.probeGatewayReachable({
        url: !remoteUrlChanged && storedRemoteUrl ? storedRemoteUrl : remoteUrl,
        config: baseConfig,
        originScopedDeviceAuth: true,
        configuredRemote: !remoteUrlChanged,
        token: remoteProbeAuth?.auth.token,
        ...(remoteProbeAuth?.auth.password ? { password: remoteProbeAuth.auth.password } : {}),
      })
    : null;

  const mode =
    opts.mode ??
    (flow === "quickstart"
      ? "local"
      : ((await prompter.select({
          message: t("wizard.setup.whatSetup"),
          options: [
            {
              value: "local",
              label: t("wizard.setup.localGateway"),
              hint: localProbe.ok
                ? t("wizard.setup.localGatewayReachable", { url: localUrl })
                : t("wizard.setup.localGatewayMissing", { url: localUrl }),
            },
            {
              value: "remote",
              label: t("wizard.setup.remoteGateway"),
              hint: !remoteUrl
                ? t("wizard.setup.remoteGatewayMissing")
                : remoteProbe?.ok
                  ? t("wizard.setup.remoteGatewayReachable", { url: remoteUrl })
                  : t("wizard.setup.remoteGatewayUnreachable", { url: remoteUrl }),
            },
          ],
        })) as OnboardMode));

  if (mode === "remote") {
    const { promptRemoteGatewayConfig } =
      remoteOnboard ?? (await import("../commands/onboard-remote.js"));
    const { applySkipBootstrapConfig } = await import("../commands/onboard-config.js");
    const { logConfigUpdated } = await import("../config/logging.js");
    let nextConfig = await promptRemoteGatewayConfig(remoteSeedConfig, prompter, {
      secretInputMode: opts.secretInputMode,
      ...(opts.remoteUrl !== undefined ? { remoteOriginUrl: storedRemoteUrl } : {}),
    });
    nextConfig = opts.skipBootstrap ? applySkipBootstrapConfig(nextConfig) : nextConfig;
    nextConfig = onboardHelpers.applyWizardMetadata(nextConfig, { command: "onboard", mode });
    prompter.disableBackNavigation?.();
    await commitSetupConfigFile(nextConfig, {
      allowConfigSizeDrop: false,
    });
    logConfigUpdated(runtime);
    await prompter.outro(t("wizard.setup.remoteConfigured"));
    return;
  }

  if (hasAuthoredRoster) {
    const { agentId, agentDir } = resolveOnboardingSetupTarget(baseConfig);
    const { preflightOpenClawDatabaseSchemas } =
      await import("../state/openclaw-database-preflight.js");
    const schemas = await preflightOpenClawDatabaseSchemas(
      {
        env: process.env,
        agentAdmissionConfig: baseConfig,
        configuredAgentDatabaseTargets: [
          { agentId, path: path.join(agentDir, "openclaw-agent.sqlite") },
        ],
        configuredAgentDatabaseCandidatePaths: [],
        preserveSourceArtifacts: true,
      },
      "runtime",
    );
    if (
      schemas.pendingMigrations?.some(
        (store) => store.kind === "agent" && store.agentId === agentId,
      )
    ) {
      await prompter.outro(
        t("wizard.setup.databaseUpgradeRequired", {
          command: formatCliCommand("openclaw doctor --fix"),
        }),
      );
      return runtime.exit(1);
    }
  }

  const workspaceInput =
    opts.workspace ??
    (flow === "quickstart"
      ? (baseConfig.agents?.defaults?.workspace ?? onboardHelpers.DEFAULT_WORKSPACE)
      : await prompter.text({
          message: t("wizard.setup.workspaceDirectory"),
          initialValue: baseConfig.agents?.defaults?.workspace ?? onboardHelpers.DEFAULT_WORKSPACE,
          validate: (value) =>
            validateSetupWorkspacePath(value.trim() || onboardHelpers.DEFAULT_WORKSPACE),
        }));

  const requestedWorkspaceDir = resolveUserPath(
    workspaceInput.trim() || onboardHelpers.DEFAULT_WORKSPACE,
  );

  const { applyLocalSetupWorkspaceConfig, applySkipBootstrapConfig, describeSetupToolProfile } =
    await import("../commands/onboard-config.js");
  const { workspaceDir, allowWorkspaceChange } = await resolveSetupWorkspaceSelection({
    baseConfig,
    requestedWorkspaceDir,
    prompter,
    hasAuthoredRoster,
  });
  if (opts.authChoice === undefined) {
    const { inferAuthChoiceFromFlags } =
      await import("../commands/onboard-non-interactive/local/auth-choice-inference.js");
    const inferred = inferAuthChoiceFromFlags(opts, { config: baseConfig, workspaceDir });
    if (inferred.matches.length > 1) {
      runtime.error(
        `Multiple provider credential flags (${inferred.matches.map((match) => match.label).join(", ")}). Use one flag or pass --auth-choice explicitly.`,
      );
      return runtime.exit(1);
    }
    opts = inferred.choice ? { ...opts, authChoice: inferred.choice } : opts;
  }
  const firstAgent = await firstAgentOnboarding.promptFirstOnboardingAgent(
    hasAuthoredRoster,
    opts.agentName,
    prompter,
    opts.nonInteractive,
    { skipUi: opts.skipUi },
  );
  let nextConfig: OpenClawConfig = applyLocalSetupWorkspaceConfig(
    baseConfig,
    requestedWorkspaceDir,
    { allowWorkspaceChange: allowWorkspaceChange || !hasAuthoredRoster },
  );
  nextConfig = opts.skipBootstrap ? applySkipBootstrapConfig(nextConfig) : nextConfig;
  const preModelAuthConfig = nextConfig;
  let stagedModelAuth: SetupModelAuthCandidate | undefined;
  if (!keepExistingModelConfig || (opts.authChoice !== undefined && opts.authChoice !== "skip")) {
    stagedModelAuth = await runSetupModelAuthStep({
      config: nextConfig,
      opts,
      prompter,
      runtime,
      pendingAgent: hasAuthoredRoster
        ? undefined
        : { name: firstAgent?.name ?? "main", workspaceDir },
      preserveExistingModelSelection: keepExistingModelConfig,
      assertCurrent: assertConfigCurrent,
    });
    nextConfig = stagedModelAuth.config;
  }

  const { configureGatewayForSetup } = await import("./setup.gateway-config.js");
  const gateway = await configureGatewayForSetup({
    flow: wizardFlow,
    baseConfig,
    nextConfig,
    quickstartGateway,
    secretInputMode: opts.secretInputMode,
    prompter,
  });
  if (allowWorkspaceChange) {
    await fs.mkdir(workspaceDir, { recursive: true });
  }
  const { ensureOnboardingAgent } = await import("../commands/onboard-agent.js");
  const onboardingAgent = await ensureOnboardingAgent({
    config: gateway.nextConfig,
    workspace: workspaceDir,
    preserveCandidateRoster: usedImportFlow && hasAuthoredRoster,
    baseConfig: setupConfigMergeBase,
    ...(stagedModelAuth?.authProfiles.length
      ? { expectedConfigHash: currentSetupSnapshot.hash ?? null }
      : {}),
    ...(firstAgent ? { firstAgent } : {}),
  });
  if (onboardingAgent.configHash) {
    const createdAuthority = await readSetupConfigAuthority();
    if (createdAuthority.snapshot.hash !== onboardingAgent.configHash) {
      throw new ConfigMutationConflictError(
        "config changed after first-agent creation; rerun setup",
      );
    }
    assertConfigCurrent = createdAuthority.assertCurrent;
  }
  nextConfig = onboardingAgent.config;
  setupConfigMergeBase = structuredClone(onboardingAgent.configBase);
  const migrationWarnings = onboardingAgent.sessionMigrationWarnings;
  await firstAgentOnboarding.showSessionMigrationWarnings(prompter, migrationWarnings);

  const modelAuth = await completeSetupModelAuth({
    config: nextConfig,
    baseConfig: preModelAuthConfig,
    sourceConfig: currentSetupSnapshot.sourceConfig,
    stagedCandidate: stagedModelAuth,
    opts,
    prompter,
    runtime,
    usedImportFlow,
    keepExistingModelConfig,
    importedInferenceVerified,
    assertCurrent: assertConfigCurrent,
    configTarget: createWizardInferenceConfigTarget(commitSetupConfigFile),
  });
  nextConfig = modelAuth.config;
  const liveModelVerified = modelAuth.verified;

  if (!modelAuth.persisted) {
    const committed = await commitSetupConfigFile(nextConfig, {
      allowConfigSizeDrop: false,
    });
    nextConfig = committed.nextConfig;
  }

  prompter.disableBackNavigation?.();
  if (opts.skipChannels) {
    await prompter.note(t("wizard.setup.skipChannels"), t("wizard.setup.channelsTitle"));
  } else {
    const { listChannelPlugins } = await import("../channels/plugins/index.js");
    const { createChannelSetupHooks, setupChannels } = await import("../flows/channel-setup.js");
    const { storeChannelSetupCredentials } =
      await import("../commands/channels/plugin-config-persistence.js");
    const channelSetup = createChannelSetupHooks({ runtime });
    const quickstartAllowFromChannels =
      flow === "quickstart"
        ? listChannelPlugins()
            .filter((plugin) => plugin.meta.quickstartAllowFrom)
            .map((plugin) => plugin.id)
        : [];
    const configBeforeChannels = nextConfig;
    nextConfig = await setupChannels(nextConfig, runtime, prompter, {
      allowIMessageInstall: true,
      allowSignalInstall: true,
      deferStatusUntilSelection: flow === "quickstart",
      forceAllowFromChannels: quickstartAllowFromChannels,
      skipDmPolicyPrompt: flow === "quickstart",
      skipConfirm: flow === "quickstart",
      quickstartDefaults: flow === "quickstart",
      secretInputMode: opts.secretInputMode,
      onPostWriteHook: channelSetup.onPostWriteHook,
    });
    nextConfig = await storeChannelSetupCredentials({
      cfg: nextConfig,
      previousConfig: configBeforeChannels,
    });
    const committed = await commitSetupConfigFile(nextConfig, { allowConfigSizeDrop: false });
    await channelSetup.runPostWriteHooks(committed.path);
    nextConfig = committed.nextConfig;
  }

  if (opts.skipChannels) {
    const committed = await commitSetupConfigFile(nextConfig, {
      allowConfigSizeDrop: false,
    });
    nextConfig = committed.nextConfig;
  }
  let onboardingTarget = resolveOnboardingSetupTarget(nextConfig);
  const { logConfigUpdated } = await import("../config/logging.js");
  logConfigUpdated(runtime);
  await onboardHelpers.ensureWorkspaceAndSessions(onboardingTarget.workspaceDir, runtime, {
    skipBootstrap: Boolean(nextConfig.agents?.defaults?.skipBootstrap),
    skipOptionalBootstrapFiles: nextConfig.agents?.defaults?.skipOptionalBootstrapFiles,
    agentId: onboardingTarget.agentId,
  });

  if (!usedImportFlow) {
    const { runSetupMemoryImportStep } = await import("./setup.memory-import.js");
    await runSetupMemoryImportStep({
      config: nextConfig,
      agentId: onboardingTarget.agentId,
      prompter,
      runtime,
    });
  }

  if (!opts.nonInteractive) {
    const { runMemorySetupFlow } = await import("../flows/memory-setup.js");
    nextConfig = await runMemorySetupFlow(nextConfig, prompter, {
      agentDir: onboardingTarget.agentDir,
      secretInputMode: opts.secretInputMode,
    });
  }

  if (opts.skipSearch) {
    await prompter.note(t("wizard.setup.skipSearch"), t("wizard.setup.searchTitle"));
  } else {
    const { runSearchSetupFlow } = await import("../flows/search-setup.js");
    const searchSetup = await runSearchSetupFlow(nextConfig, runtime, prompter, {
      quickstartDefaults: flow === "quickstart",
      secretInputMode: opts.secretInputMode,
    });
    nextConfig = searchSetup.config;
  }

  if (opts.skipSkills) {
    await prompter.note(t("wizard.setup.skipSkills"), t("wizard.setup.skillsTitle"));
  } else {
    const { setupSkills } = await import("../commands/onboard-skills.js");
    nextConfig = await setupSkills(nextConfig, onboardingTarget.workspaceDir, runtime, prompter, {
      nodeManager: opts.nodeManager,
    });
  }

  let commitAppRecommendationResult: (() => Promise<void>) | undefined;
  if (flow !== "quickstart") {
    const { setupOfficialPluginInstalls } = await import("./setup.official-plugins.js");
    nextConfig = await setupOfficialPluginInstalls({
      config: nextConfig,
      prompter,
      runtime,
      workspaceDir: onboardingTarget.workspaceDir,
    });
    const { setupAppRecommendations } = await import("./setup.app-recommendations.js");
    const recommendationOutcome = await setupAppRecommendations({
      config: nextConfig,
      prompter,
      runtime,
      workspaceDir: onboardingTarget.workspaceDir,
      modelRouteVerified: liveModelVerified,
    });
    nextConfig = recommendationOutcome.config;
    commitAppRecommendationResult = recommendationOutcome.commitResult;
    const { setupPluginConfig } = await import("./setup.plugin-config.js");
    nextConfig = await setupPluginConfig({
      config: nextConfig,
      prompter,
      workspaceDir: onboardingTarget.workspaceDir,
    });
  }

  if (!opts.skipHooks) {
    const { enableDefaultOnboardingInternalHooks } = await import("../commands/onboard-hooks.js");
    nextConfig = enableDefaultOnboardingInternalHooks(nextConfig);
  }

  nextConfig = onboardHelpers.applyWizardMetadata(nextConfig, { command: "onboard", mode });
  const committed = await commitSetupConfigFile(nextConfig, {
    allowConfigSizeDrop: false,
  });
  nextConfig = committed.nextConfig;
  onboardingTarget = resolveOnboardingSetupTarget(nextConfig);
  await commitAppRecommendationResult?.();
  if (
    !opts.nonInteractive &&
    !usedImportFlow &&
    !baseConfig.wizard?.lastRunAt &&
    opts.desktopSetupScope?.canOffer?.() !== false
  ) {
    const { setupGatewayDesktop } = await import("./setup.desktop.js");
    nextConfig = await setupGatewayDesktop({
      config: nextConfig,
      configPath: snapshot.path,
      prompter: desktopPrompter(prompter, opts.desktopSetupScope?.signal),
      agentId: onboardingTarget.agentId,
      scope: opts.desktopSetupScope,
    });
  }
  const toolProfileLine = describeSetupToolProfile(nextConfig, onboardingTarget.agentId);
  if (toolProfileLine) {
    await prompter.note(toolProfileLine, "Tool profile");
  }

  const { finalizeSetupWizard } = await import("./setup.finalize.js");
  const finalizeResult = await finalizeSetupWizard({
    flow: wizardFlow,
    opts,
    baseConfig,
    hadExistingConfig: snapshot.exists,
    requestWelcome,
    nextConfig,
    workspaceDir: onboardingTarget.workspaceDir,
    settings: gateway.settings,
    prompter,
    runtime,
  });
  await acknowledgeMigrationPromotion?.();
  if (finalizeResult.requestedServiceFailed) {
    runtime.exit(1);
  } else if (finalizeResult.launchedTui) {
    runtime.exit(0);
  }
}
