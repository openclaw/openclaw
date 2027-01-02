import { randomUUID } from "node:crypto";
import path from "node:path";
import { formatCliCommand } from "../cli/command-format.js";
import { throwExpectedCliError } from "../cli/expected-cli-error.js";
import { isUnconfiguredConfigSource } from "../cli/fresh-install-config.js";
import { hasResolvedRosterBeforeMigrations } from "../config/agent-roster-provenance.js";
import { formatConfigIssueLines } from "../config/issue-format.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  formatUserCliCommand,
  formatUserRecoveryCliCommand,
} from "../daemon/durable-service-entrypoint.js";
import { formatErrorMessage } from "../infra/errors.js";
import { withConsoleSubsystemsSuppressed } from "../logging/console.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type { RuntimeEnv } from "../runtime.js";
import type { SetupInferenceDetection } from "../system-agent/setup-inference.js";
import { displayPath, resolveUserPath } from "../utils.js";
import { t } from "../wizard/i18n/index.js";
import {
  resolveOnboardingAgentTarget,
  resolveSystemAgentOnboardingTarget,
} from "./onboard-agent-target.js";
import { promptFirstOnboardingAgent, showSessionMigrationWarnings } from "./onboard-first-agent.js";
import {
  persistGuidedAccessMode,
  requestGuidedOnboardingConsent,
  type GuidedAccessMode,
} from "./onboard-guided-consent.js";
import { noteRecommendedInstalls, runManualStage } from "./onboard-guided-manual.js";
import { enableDefaultOnboardingInternalHooks } from "./onboard-hooks.js";
import {
  hasInteractiveOnboardingTty,
  runGuidedOnboardingHandoff,
  type GuidedOnboardingHandoff,
  type GuidedOnboardingHandoffDeps,
  runInteractiveOnboarding,
} from "./onboard-interactive-runner.js";
import { existingRosterMessage } from "./onboard-options.js";
import type { OnboardOptions } from "./onboard-types.js";

export type GuidedOnboardingDeps = GuidedOnboardingHandoffDeps & {
  detect?: typeof import("../system-agent/setup-inference.js").detectSetupInference;
  activate?: typeof import("../system-agent/setup-inference.js").activateSetupInference;
  listSavedCandidates?: typeof import("../system-agent/setup-inference-detect.js").listSavedSetupInferenceRetryCandidates;
  persistRiskAcknowledgement?: (config: OpenClawConfig) => Promise<string | void>;
  persistAccessMode?: (mode: GuidedAccessMode) => Promise<void>;
  handoffMode?: "hatch" | "chat";
  runSetupMemoryImportStep?: typeof import("../wizard/setup.memory-import.js").runSetupMemoryImportStep;
};

async function runGuidedOnboardingFlow(
  opts: OnboardOptions,
  runtime: RuntimeEnv,
  deps: GuidedOnboardingDeps,
): Promise<GuidedOnboardingHandoff | null> {
  const onboardHelpers = await import("./onboard-helpers.js");
  const { createClackPrompter } = await import("../wizard/clack-prompter.js");
  const prompter = createClackPrompter();
  await onboardHelpers.printWizardHeader(runtime);
  await prompter.intro(t("wizard.guided.custodianIntro"));
  await prompter.note(t("wizard.guided.escapeHatches"), t("wizard.guided.welcomeTitle"));

  const { readConfigFileSnapshot } = await import("../config/config.js");
  const snapshot = await readConfigFileSnapshot();
  if (snapshot.exists && !snapshot.valid) {
    const issues =
      snapshot.issues.length > 0
        ? formatConfigIssueLines(snapshot.issues, "-").join("\n")
        : t("wizard.guided.invalidConfigUnknown");
    await prompter.note(
      t("wizard.guided.invalidConfigDetails", {
        path: displayPath(snapshot.path),
        issues,
      }),
      t("wizard.setup.invalidConfigTitle"),
    );
    await prompter.outro(
      t("wizard.guided.invalidConfigRepair", {
        fixCommand: formatCliCommand("openclaw doctor --fix"),
        inspectCommand: formatCliCommand("openclaw config validate"),
      }),
    );
    runtime.exit(1);
    return null;
  }
  const existingConfig =
    snapshot.exists && snapshot.valid ? (snapshot.sourceConfig ?? snapshot.config) : {};
  const unconfigured = isUnconfiguredConfigSource(
    snapshot.sourceConfigBeforeMigrations ?? existingConfig,
  );
  const custodianMode = (deps.handoffMode ?? "hatch") === "hatch";
  const localOnboarding = custodianMode
    ? await import("../state/local-onboarding-state.js")
    : undefined;
  const previousLocalSetup = localOnboarding?.readLocalOnboardingState(snapshot.path);
  const offerQuickstart =
    custodianMode &&
    (!snapshot.exists || unconfigured) &&
    existingConfig.wizard?.accessMode !== "guarded" &&
    opts.nonInteractive !== true &&
    opts.skipUi !== true &&
    opts.tui !== true;
  const consent = await requestGuidedOnboardingConsent({
    opts,
    prompter,
    config: existingConfig,
    offerQuickstart,
    persistRiskAcknowledgement: deps.persistRiskAcknowledgement,
  });
  const { quickstart } = consent;
  const { config: acknowledgedConfig, securityAcknowledgedAt: onboardingSecurityAcknowledgedAt } =
    consent;
  let localSetup = snapshot.exists
    ? localOnboarding?.readLocalOnboardingStateForConfig(snapshot.path, existingConfig)
    : undefined;
  const resumingSetup = localSetup?.status === "pending";
  const hasAuthoredRoster = hasResolvedRosterBeforeMigrations(snapshot);
  if (opts.team && hasAuthoredRoster) {
    throw new Error(existingRosterMessage(opts));
  }
  const firstAgent =
    resumingSetup && localSetup?.teamCoordinatorId && !hasAuthoredRoster
      ? { name: localSetup.teamCoordinatorId, team: true }
      : await promptFirstOnboardingAgent(hasAuthoredRoster, opts.agentName, prompter, quickstart, {
          team: opts.team,
          offerTeam: opts.nonInteractive !== true,
          skipUi: opts.skipUi,
        });

  if (previousLocalSetup?.status === "pending" && localSetup === undefined) {
    const currentSnapshot = await readConfigFileSnapshot();
    const currentAcknowledgement = currentSnapshot.valid
      ? (currentSnapshot.sourceConfig ?? currentSnapshot.config).wizard?.securityAcknowledgedAt
      : undefined;
    if (
      currentAcknowledgement === previousLocalSetup.securityAcknowledgedAt ||
      (currentAcknowledgement && currentAcknowledgement !== onboardingSecurityAcknowledgedAt)
    ) {
      throw new Error("Another onboarding run already owns this installation. Retry setup.");
    }
  }
  const replacePreviousSetup =
    !snapshot.exists ||
    (previousLocalSetup?.status === "pending" && localSetup === undefined) ||
    (previousLocalSetup?.status === "completed" && unconfigured);
  const handoffAgentId = firstAgent?.team
    ? normalizeAgentId(firstAgent.name)
    : resumingSetup && hasAuthoredRoster
      ? (localSetup?.teamCoordinatorId ??
        resolveSystemAgentOnboardingTarget(existingConfig).agentId)
      : undefined;
  if (
    localSetup?.status === "pending" &&
    opts.workspace?.trim() &&
    resolveUserPath(opts.workspace.trim()) !== resolveUserPath(localSetup.workspace)
  ) {
    throw new Error(
      "Another onboarding run owns a different workspace. Retry onboarding with its approved workspace.",
    );
  }
  const assertLocalSetupOwner = (config: OpenClawConfig) => {
    if (
      localSetup?.status === "pending" &&
      localOnboarding?.readLocalOnboardingStateForConfig(snapshot.path, config)?.runId !==
        localSetup.runId
    ) {
      throw new Error("Another onboarding run replaced this setup operation. Retry onboarding.");
    }
  };

  let accessMode: GuidedAccessMode = "full";
  if (custodianMode && !quickstart) {
    const accessChoice = await prompter.select<string>({
      message: t("wizard.guided.accessQuestion"),
      options: [
        {
          value: "full",
          label: t("wizard.guided.accessFullLabel"),
          hint: t("wizard.guided.accessFullHint"),
        },
        {
          value: "guarded",
          label: t("wizard.guided.accessGuardedLabel"),
          hint: t("wizard.guided.accessGuardedHint"),
        },
      ],
      initialValue: existingConfig.wizard?.accessMode === "guarded" ? "guarded" : "full",
    });
    accessMode = accessChoice === "guarded" ? "guarded" : "full";
  }
  if (custodianMode && existingConfig.wizard?.accessMode !== accessMode) {
    await (deps.persistAccessMode ?? persistGuidedAccessMode)(accessMode);
  }

  const workspace = resolveUserPath(
    opts.workspace?.trim() ||
      (resumingSetup ? localSetup?.workspace : undefined) ||
      acknowledgedConfig.agents?.defaults?.workspace?.trim() ||
      onboardHelpers.DEFAULT_WORKSPACE,
  );

  const conversationWorkspace = handoffAgentId
    ? hasAuthoredRoster
      ? resolveOnboardingAgentTarget(existingConfig, handoffAgentId).workspaceDir
      : path.join(workspace, handoffAgentId)
    : workspace;

  let teamCoordinatorId =
    (resumingSetup ? localSetup?.teamCoordinatorId : undefined) ??
    (firstAgent?.team ? normalizeAgentId(firstAgent.name) : undefined);
  if (resumingSetup && hasAuthoredRoster) {
    const { matchesLocalSetupWorkspace } = await import("../system-agent/setup-recovery.js");
    if (
      localSetup?.teamCoordinatorId &&
      !(await matchesLocalSetupWorkspace(existingConfig, workspace, localSetup.teamCoordinatorId))
    ) {
      throw new Error(
        "The pending team no longer matches its approved roster and workspace. Inspect `openclaw agents list` and repair the team before retrying setup.",
      );
    }
    if (
      !teamCoordinatorId &&
      handoffAgentId &&
      (await matchesLocalSetupWorkspace(existingConfig, workspace, handoffAgentId))
    ) {
      teamCoordinatorId = handoffAgentId;
    }
  }

  const activateInference =
    deps.activate ?? (await import("../system-agent/setup-inference.js")).activateSetupInference;
  const detect =
    deps.detect ?? (await import("../system-agent/setup-inference.js")).detectSetupInference;
  let detection: SetupInferenceDetection | undefined;
  const claimLocalSetup = (sourceConfig: OpenClawConfig) => {
    if (!localOnboarding) {
      return;
    }
    const committedSecurityAcknowledgedAt = sourceConfig.wizard?.securityAcknowledgedAt;
    if (committedSecurityAcknowledgedAt !== onboardingSecurityAcknowledgedAt) {
      throw new Error(
        "The onboarding configuration changed before inference could be saved. Retry onboarding.",
      );
    }
    if (localSetup?.status === "pending") {
      assertLocalSetupOwner(sourceConfig);
      return;
    }
    const runId = randomUUID();
    const claimedSetup = localOnboarding.beginLocalOnboarding({
      configPath: snapshot.path,
      workspace,
      ...(teamCoordinatorId ? { teamCoordinatorId } : {}),
      securityAcknowledgedAt: committedSecurityAcknowledgedAt,
      runId,
      ...(replacePreviousSetup
        ? {
            replace: true,
            ...(previousLocalSetup ? { expectedRunId: previousLocalSetup.runId } : {}),
          }
        : {}),
    });
    if (claimedSetup.runId !== runId) {
      throw new Error("Another onboarding run already owns this installation. Retry setup.");
    }
    localSetup = claimedSetup;
  };
  const assertLocalSetupEffects = () => {
    if (!localSetup || !localOnboarding) {
      return;
    }
    const current = localOnboarding.readLocalOnboardingState(snapshot.path);
    if (
      current?.status !== "pending" ||
      current.runId !== localSetup.runId ||
      current.securityAcknowledgedAt !== localSetup.securityAcknowledgedAt
    ) {
      throw new Error("Another onboarding run replaced this setup operation. Retry onboarding.");
    }
  };
  const setupAgentId =
    resumingSetup && hasAuthoredRoster ? localSetup?.teamCoordinatorId : undefined;
  const activate: NonNullable<GuidedOnboardingDeps["activate"]> = async (params) => {
    const activationParams = setupAgentId ? { ...params, agentId: setupAgentId } : params;
    if (
      !localOnboarding ||
      (!resumingSetup && (existingConfig.gateway || detection?.setupComplete === true))
    ) {
      return await activateInference(activationParams);
    }
    return await activateInference({
      ...activationParams,
      onCommitStarted: (sourceConfig) => {
        params.onCommitStarted?.(sourceConfig);
        claimLocalSetup(sourceConfig);
      },
    });
  };

  const wantsDiscovery =
    accessMode === "full" ||
    (await prompter.select<string>({
      message: t("wizard.guided.lookAroundQuestion"),
      options: [
        { value: "look", label: t("wizard.guided.lookAroundYes") },
        { value: "manual", label: t("wizard.guided.lookAroundManual") },
      ],
      initialValue: "look",
    })) !== "manual";

  if (wantsDiscovery) {
    const detectionProgress = prompter.progress(t("wizard.guided.detecting"));
    detection = await detect();
    detectionProgress.stop(t("wizard.guided.detected"));
    if (detection.candidates.length === 0) {
      // With a free start, the manual stage asks one question instead of listing what is missing.
      if (!detection.authOptions.some((option) => option.free)) {
        await prompter.note(t("wizard.guided.foundNothing"), t("wizard.guided.detectedTitle"));
        await noteRecommendedInstalls(prompter, detection.recommendedInstalls);
      }
    } else {
      const candidates = detection.candidates.map((candidate) =>
        t("wizard.guided.detectedCandidate", {
          label: candidate.label,
          detail: candidate.detail,
          recommended: "",
        }),
      );
      await prompter.note(candidates.join("\n"), t("wizard.guided.detectedTitle"));
      const codingAgents = !custodianMode
        ? []
        : detection.candidates
            .filter(
              (candidate) => candidate.kind === "claude-cli" || candidate.kind === "codex-cli",
            )
            .map((candidate) => candidate.label);
      if (codingAgents.length > 0) {
        await prompter.note(
          t("wizard.guided.codingAgentQuip", { labels: codingAgents.join(", ") }),
          t("wizard.guided.detectedTitle"),
        );
      }
    }
    if (detection.unavailableCandidates.length > 0) {
      const unavailable = detection.unavailableCandidates.map((candidate) =>
        t("wizard.guided.unavailableCandidate", {
          label: candidate.label,
          detail: candidate.detail,
          reason: candidate.reason,
        }),
      );
      await prompter.note(unavailable.join("\n"), t("wizard.guided.unavailableTitle"));
    }
  } else {
    const { listManualSetupInferenceDetection } =
      await import("../system-agent/setup-inference.js");
    detection = await listManualSetupInferenceDetection();
  }

  // Only a free start brings its choice to guided setup; every other choice opens classic setup.
  const freeStart = opts.authChoice;
  if (
    freeStart &&
    !detection.authOptions.some((option) => option.free && option.id === freeStart)
  ) {
    throw new Error(
      `Auth choice "${freeStart}" is not available with this configuration. Run ${formatCliCommand("openclaw onboard")} to choose interactively.`,
    );
  }
  const resultLines = await runManualStage({
    detection,
    freeStart,
    ...(deps.activate
      ? {}
      : {
          findSavedFreeStart: async (authChoice: string) => {
            const { findSavedFreeStart } = await import("../system-agent/saved-free-start.js");
            return await findSavedFreeStart({
              config: existingConfig,
              agentId: setupAgentId,
              authChoice,
            });
          },
        }),
    ...(wantsDiscovery
      ? {
          refreshSavedCandidates: async () =>
            await (
              deps.listSavedCandidates ??
              (await import("../system-agent/setup-inference-detect.js"))
                .listSavedSetupInferenceRetryCandidates
            )(setupAgentId),
        }
      : {}),
    config: existingConfig,
    workspace,
    runtime,
    prompter,
    activate,
  });
  const skippedInference = resultLines === null;
  const resolveNextStepCommands = async () => ({
    onboardCommand: await formatUserCliCommand("onboard"),
    channelsCommand: await formatUserCliCommand("channels add"),
    dashboardCommand: await formatUserCliCommand("dashboard"),
  });
  if (localOnboarding && (resumingSetup || (!existingConfig.gateway && !detection.setupComplete))) {
    const { withConfigMutationExclusive } = await import("../config/config.js");
    await withConfigMutationExclusive(async (sourceConfig) => claimLocalSetup(sourceConfig));
  }
  if (resultLines?.length) {
    await prompter.note(resultLines.join("\n"), t("wizard.guided.appliedTitle"));
  }

  const persistedSnapshot = await readConfigFileSnapshot();
  let persistedConfig = persistedSnapshot.valid
    ? (persistedSnapshot.sourceConfig ?? persistedSnapshot.config)
    : acknowledgedConfig;
  const importMemories = async () => {
    const runMemoryImport =
      deps.runSetupMemoryImportStep ??
      (await import("../wizard/setup.memory-import.js")).runSetupMemoryImportStep;
    await runMemoryImport({
      config: persistedConfig,
      agentId: resolveOnboardingAgentTarget(persistedConfig, handoffAgentId).agentId,
      prompter,
      runtime,
    });
  };
  if (!custodianMode) {
    if (skippedInference) {
      await prompter.note(
        t("wizard.guided.nextStepsWithoutAi", {
          workspace,
          ...(await resolveNextStepCommands()),
        }),
        t("wizard.guided.nextStepsTitle"),
      );
      return null;
    }
    if (wantsDiscovery) {
      await importMemories();
    }
    return {
      workspace: conversationWorkspace,
      next: "chat",
      ...(firstAgent ? { agentName: firstAgent.name } : {}),
    };
  }

  const alreadyConfigured =
    localSetup?.status !== "pending" && Boolean(detection?.setupComplete || existingConfig.gateway);
  let gatewayRunsWithoutTerminal = false;
  let gatewayReady = false;
  const { resolveSetupWorkspaceSelection } = await import("../wizard/setup.workspace.js");
  const workspaceSelection = await resolveSetupWorkspaceSelection({
    baseConfig: existingConfig,
    requestedWorkspaceDir: workspace,
    approvedWorkspaceDir: resumingSetup && teamCoordinatorId ? localSetup?.workspace : undefined,
    prompter,
    canConfirmMove: !alreadyConfigured,
  });
  const { allowWorkspaceChange, conflict: workspaceConflict } = workspaceSelection;
  const appliedWorkspace = workspaceSelection.workspaceDir;
  if (
    localSetup?.status === "pending" &&
    resolveUserPath(appliedWorkspace) !== localSetup.workspace
  ) {
    throw new Error(
      "Another onboarding run owns a different workspace. Retry onboarding with its approved workspace.",
    );
  }
  const chosenUi = opts.skipUi === true || opts.tui === true;
  const hostsForegroundGatewayOnDecline = quickstart || (!alreadyConfigured && !chosenUi);
  if (alreadyConfigured) {
    if (!skippedInference) {
      await prompter.note(t("wizard.guided.alreadySetUp"), t("wizard.guided.welcomeTitle"));
    }
    if (workspaceConflict) {
      await prompter.note(
        t("wizard.guided.workspaceConflictClassic", {
          command: formatCliCommand("openclaw onboard --classic"),
        }),
        t("wizard.setup.workspaceConflictTitle"),
      );
    }
    if (!hasAuthoredRoster) {
      const { ensureOnboardingAgent } = await import("./onboard-agent.js");
      const created = await ensureOnboardingAgent({
        config: persistedConfig,
        workspace: appliedWorkspace,
        baseConfig: persistedConfig,
        firstAgent,
      });
      persistedConfig = created.config;
      await showSessionMigrationWarnings(prompter, created.sessionMigrationWarnings);
    }
  } else {
    const { canOfferGatewayServiceForOnboarding } =
      await import("../wizard/setup.gateway-service-offer.js");
    // Every fresh guided setup asks before installing a persistent service.
    let keepGatewayRunning = false;
    if (!skippedInference && (await canOfferGatewayServiceForOnboarding())) {
      await prompter.note(
        t(
          hostsForegroundGatewayOnDecline
            ? "wizard.guided.quickstartKeepRunningDetailsForeground"
            : "wizard.guided.quickstartKeepRunningDetails",
        ),
        t("wizard.guided.quickstartKeepRunningTitle"),
      );
      if (!hostsForegroundGatewayOnDecline) {
        const installCommand = await formatUserRecoveryCliCommand("gateway install");
        if (prompter.plain) {
          await prompter.plain(installCommand);
        } else {
          runtime.log(installCommand);
        }
      }
      keepGatewayRunning = await prompter.confirm({
        message: t("wizard.guided.quickstartKeepRunningQuestion"),
        initialValue: true,
      });
    }
    const applyProgress = prompter.progress(t("wizard.guided.settingUp"));
    let setupFailureTitle: string | undefined;
    try {
      if (localSetup?.status === "pending") {
        const ownerSnapshot = await readConfigFileSnapshot();
        if (
          !ownerSnapshot.exists ||
          !ownerSnapshot.valid ||
          resolveUserPath(ownerSnapshot.path) !== localSetup.configPath
        ) {
          throw new Error(
            "Another onboarding run replaced this setup operation. Retry onboarding.",
          );
        }
        assertLocalSetupOwner(ownerSnapshot.sourceConfig ?? ownerSnapshot.config);
      }
      const { applySystemAgentSetup } = await import("../system-agent/setup-apply.js");
      const applied = await withConsoleSubsystemsSuppressed(() =>
        applySystemAgentSetup(
          {
            workspace,
            ...(firstAgent ? { firstAgent } : {}),
            ...(teamCoordinatorId ? { teamCoordinatorId } : {}),
            allowWorkspaceChange: allowWorkspaceChange || localSetup?.status === "pending",
            ...(resumingSetup ? { resume: true } : {}),
            ...(localSetup?.status === "pending"
              ? { assertCommitPreconditions: assertLocalSetupOwner }
              : {}),
            ...(!opts.skipHooks && !skippedInference
              ? { finalizeConfig: enableDefaultOnboardingInternalHooks }
              : {}),
            surface: "cli",
            installDaemon: keepGatewayRunning,
            runtime,
          },
          localSetup?.status === "pending"
            ? { beforePersistentApply: assertLocalSetupEffects }
            : undefined,
        ),
      );
      applyProgress.stop();
      const gateway = applied.gateway;
      const notes =
        opts.skipUi && !teamCoordinatorId && gateway.status === "failed"
          ? applied.lines.filter((line) => line !== `Gateway service: ${gateway.error}`)
          : applied.lines;
      if (notes.length > 0) {
        const detail = notes.join("\n");
        const failed = !applied.workspaceReady || gateway.status === "failed";
        await prompter.note(
          opts.skipUi && failed ? formatErrorMessage(detail) : detail,
          t("wizard.guided.localSetupTitle"),
        );
      }
      if (!applied.workspaceReady) {
        setupFailureTitle = t("wizard.guided.workspaceSetupFailed");
        const workspaceError =
          "The agent workspace could not be prepared. Retry onboarding to finish setup.";
        throw new Error(
          opts.skipUi && !teamCoordinatorId && gateway.status === "failed"
            ? `${workspaceError}\n${gateway.error}`
            : workspaceError,
        );
      }
      if (gateway.status === "failed") {
        setupFailureTitle = t("wizard.guided.gatewaySetupFailed");
        throw new Error(gateway.error);
      }
      gatewayReady = gateway.status === "ready" || gateway.reason === "external";
      gatewayRunsWithoutTerminal =
        gateway.status === "skipped" ? gateway.reason === "external" : keepGatewayRunning;
      const appliedSnapshot =
        localSetup?.status === "pending"
          ? await (
              await import("../system-agent/setup-recovery.js")
            ).completeLocalSetupRecovery({
              owner: localSetup,
              appliedConfigPath: applied.configPath,
              teamCoordinatorId,
            })
          : await readConfigFileSnapshot();
      if (!appliedSnapshot.valid) {
        throw new Error("Setup wrote an invalid OpenClaw config.");
      }
      persistedConfig = appliedSnapshot.sourceConfig ?? appliedSnapshot.config;
    } catch (error) {
      const failureTitle = setupFailureTitle ?? t("wizard.guided.setupFailed");
      applyProgress.stop(failureTitle);
      if (teamCoordinatorId) {
        throw new Error(
          `Onboarding did not complete: ${error instanceof Error ? error.message : String(error)} Run \`openclaw agents list\` to inspect the roster, then retry with the same --workspace after resolving the error.`,
          { cause: error },
        );
      }
      if (opts.skipUi) {
        if (setupFailureTitle === undefined) {
          throw error;
        }
        const retryCommand = await formatUserRecoveryCliCommand("onboard --skip-ui");
        throwExpectedCliError(
          `${formatErrorMessage(error)}\nAfter resolving the error, run \`${retryCommand}\` with your other setup options. Omit --reset and --reset-scope to resume setup.`,
        );
      }
      await prompter.note(
        t("wizard.guided.applyFailedFallback", {
          detail: error instanceof Error ? error.message : String(error),
        }),
        failureTitle,
      );
      if (skippedInference) {
        throw error;
      }
      return {
        workspace: conversationWorkspace,
        next: "chat",
        ...(firstAgent ? { agentName: firstAgent.name } : {}),
      };
    }
  }
  const agentWorkspace = handoffAgentId
    ? resolveOnboardingAgentTarget(persistedConfig, handoffAgentId).workspaceDir
    : appliedWorkspace;
  if (skippedInference) {
    await prompter.note(
      t("wizard.guided.nextStepsWithoutAi", {
        workspace: agentWorkspace,
        ...(await resolveNextStepCommands()),
      }),
      t("wizard.guided.nextStepsTitle"),
    );
    await prompter.outro(t("wizard.guided.completeWithoutAi"));
    return null;
  }
  const { runMemorySetupFlow } = await import("../flows/memory-setup.js");
  const memoryConfig = await runMemorySetupFlow(persistedConfig, prompter, {
    agentDir: resolveOnboardingAgentTarget(persistedConfig, handoffAgentId).agentDir,
    secretInputMode: opts.secretInputMode,
  });
  if (memoryConfig !== persistedConfig) {
    const { writeWizardConfigFile } = await import("../wizard/setup.shared.js");
    persistedConfig = (
      await writeWizardConfigFile(memoryConfig, {
        allowConfigSizeDrop: false,
        mergeBase: persistedConfig,
      })
    ).nextConfig;
  }
  const { resolveConfiguredSetupModelForAgent } = await import("../agents/utility-model.js");
  const setupOnly =
    resolveConfiguredSetupModelForAgent({
      cfg: persistedConfig,
      agentId: handoffAgentId ?? resolveSystemAgentOnboardingTarget(persistedConfig).agentId,
    })?.modelTarget === "utility";
  if (setupOnly) {
    await prompter.note(
      `Your setup and utility model is ready. It can help finish setup here. Choose a primary model in Model Setup or run ${await formatUserCliCommand("onboard")} before regular agent chat.`,
      "Setup and utility inference",
    );
  }
  if (wantsDiscovery && !quickstart && !setupOnly) {
    await importMemories();
    const { setupAppRecommendations } = await import("../wizard/setup.app-recommendations.js");
    const recommendationOutcome = await setupAppRecommendations({
      config: persistedConfig,
      prompter,
      runtime,
      workspaceDir: agentWorkspace,
      modelRouteVerified: true,
    });
    const recommendedConfig = recommendationOutcome.config;
    if (recommendedConfig !== persistedConfig) {
      const { writeWizardConfigFile } = await import("../wizard/setup.shared.js");
      persistedConfig = (
        await writeWizardConfigFile(recommendedConfig, {
          allowConfigSizeDrop: false,
          mergeBase: persistedConfig,
        })
      ).nextConfig;
    }
    await recommendationOutcome.commitResult();
  }
  const hatchWorkspace = handoffAgentId
    ? agentWorkspace
    : alreadyConfigured
      ? resolveUserPath(
          existingConfig.agents?.defaults?.workspace?.trim() || onboardHelpers.DEFAULT_WORKSPACE,
        )
      : appliedWorkspace;
  const firstRunChat = !alreadyConfigured && !setupOnly && !teamCoordinatorId;
  // Without a service, fresh setup hosts the Gateway here unless --skip-ui or --tui chose the UI.
  if (!gatewayRunsWithoutTerminal && hostsForegroundGatewayOnDecline) {
    await prompter.outro(t("wizard.guided.setupDone"));
    return {
      next: "foreground-gateway",
      firstRunChat,
      ...(handoffAgentId ? { agentId: handoffAgentId } : {}),
    };
  }
  if (opts.skipUi === true) {
    await prompter.outro(t("wizard.guided.complete"));
    return null;
  }
  const sessionKey =
    firstRunChat && gatewayReady
      ? await (await import("./onboard-welcome.js")).requestOnboardingWelcome(persistedConfig)
      : null;
  if (opts.tui !== true) {
    const { runBrowserHatchHandoff } = await import("./onboard-browser-handoff.js");
    const handoff = await runBrowserHatchHandoff({
      config: persistedConfig,
      prompter,
      continuesInTerminal: true,
      ...(sessionKey ? { sessionKey } : {}),
      ...(handoffAgentId ? { agentId: handoffAgentId } : {}),
      ...(opts.suppressGatewayTokenOutput ? { suppressTokenOutput: true } : {}),
    });
    if (handoff) {
      await prompter.outro(t("wizard.guided.browserHandoffReady"));
      return { next: "browser" };
    }
  }
  if (setupOnly) {
    await prompter.outro("Continuing with the OpenClaw setup assistant.");
    return { workspace: hatchWorkspace, next: "chat" };
  }
  await prompter.note(t("wizard.guided.findMeLater"), t("wizard.guided.welcomeTitle"));
  await prompter.outro(t("wizard.guided.hatchingNow"));
  return {
    workspace: hatchWorkspace,
    next: "hatch",
    local: alreadyConfigured || !gatewayRunsWithoutTerminal,
    ...(sessionKey ? { sessionKey } : {}),
    ...(handoffAgentId ? { agentId: handoffAgentId } : {}),
  };
}

export async function runGuidedOnboarding(
  opts: OnboardOptions,
  runtime: RuntimeEnv,
  deps: GuidedOnboardingDeps = {},
): Promise<void> {
  if (!hasInteractiveOnboardingTty()) {
    runtime.error(t("wizard.guided.ttyRequired"));
    runtime.exit(1);
    return;
  }
  const state: { handoff: GuidedOnboardingHandoff | null } = { handoff: null };
  await runInteractiveOnboarding(async () => {
    state.handoff = await runGuidedOnboardingFlow(opts, runtime, deps);
  }, runtime);
  await runGuidedOnboardingHandoff(state.handoff, opts, runtime, deps);
}
