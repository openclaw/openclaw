import { randomUUID } from "node:crypto";
import path from "node:path";
import { formatCliCommand } from "../cli/command-format.js";
import { isUnconfiguredConfigSource } from "../cli/fresh-install-config.js";
import { hasResolvedRosterBeforeMigrations } from "../config/agent-roster-provenance.js";
import { formatConfigIssueLines } from "../config/issue-format.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatUserCliCommand } from "../daemon/durable-service-entrypoint.js";
import { withConsoleSubsystemsSuppressed } from "../logging/console.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type { RuntimeEnv } from "../runtime.js";
// Guided onboarding verifies the selected AI connection before persisting its route.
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
import { runManualStage } from "./onboard-guided-manual.js";
import { enableDefaultOnboardingInternalHooks } from "./onboard-hooks.js";
import {
  hasInteractiveOnboardingTty,
  runGuidedOnboardingHandoff,
  type GuidedOnboardingHandoff,
  type GuidedOnboardingHandoffDeps,
  runInteractiveOnboarding,
} from "./onboard-interactive-runner.js";
import type { OnboardOptions } from "./onboard-types.js";

export type GuidedOnboardingDeps = GuidedOnboardingHandoffDeps & {
  detect?: typeof import("../system-agent/setup-inference.js").detectSetupInference;
  activate?: typeof import("../system-agent/setup-inference.js").activateSetupInference;
  persistRiskAcknowledgement?: (config: OpenClawConfig) => Promise<string | void>;
  persistAccessMode?: (mode: GuidedAccessMode) => Promise<void>;
  /**
   * "hatch" (default) runs the local custodian flow: discovery consent,
   * explicit provider selection, deterministic setup apply, then the agent TUI.
   * "chat" preserves the legacy handoff into the OpenClaw system-agent chat —
   * remote-gateway onboarding requires it because setup must apply remotely.
   */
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
  // Migrations add an implicit agent roster, so only the pre-migration view shows authored setup.
  const unconfigured = isUnconfiguredConfigSource(
    snapshot.sourceConfigBeforeMigrations ?? existingConfig,
  );
  const custodianMode = (deps.handoffMode ?? "hatch") === "hatch";
  const localOnboarding = custodianMode
    ? await import("../state/local-onboarding-state.js")
    : undefined;
  // Capture receipt ownership before risk acknowledgement creates the config;
  // otherwise a concurrent fresh run could be mistaken for stale reset state.
  const previousLocalSetup = localOnboarding?.readLocalOnboardingState(snapshot.path);
  const offerQuickstart =
    custodianMode &&
    (!snapshot.exists || unconfigured) &&
    // An interrupted setup's ask-first consent must survive; quick start assumes full discovery.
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
    throw new Error(
      "An agent roster already exists. Use `openclaw agents team create` to add a team.",
    );
  }
  const firstAgent =
    resumingSetup && localSetup?.teamCoordinatorId && !hasAuthoredRoster
      ? { name: localSetup.teamCoordinatorId, team: true }
      : await promptFirstOnboardingAgent(hasAuthoredRoster, opts.agentName, prompter, quickstart, {
          team: opts.team,
          offerTeam: opts.nonInteractive !== true,
        });

  // Reset removes config but keeps SQLite. Only the original, pre-acknowledgement
  // snapshot distinguishes a new installation from an interrupted previous run.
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

  // Question zero: consent to automatic discovery is front-loaded into one
  // choice so the rest of the flow can be silent (full) or ask-first (guarded).
  // Remote-gateway onboarding (chat handoff) discovers on the gateway host and
  // keeps its legacy flow; the local-consent question would be misleading there.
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
      // Reruns default to the saved preference; accepting the default must
      // never silently downgrade a guarded choice to full discovery.
      initialValue: existingConfig.wizard?.accessMode === "guarded" ? "guarded" : "full",
    });
    accessMode = accessChoice === "guarded" ? "guarded" : "full";
  }
  if (custodianMode && existingConfig.wizard?.accessMode !== accessMode) {
    await (deps.persistAccessMode ?? persistGuidedAccessMode)(accessMode);
  }

  // Inference is the only prerequisite for OpenClaw. Use the caller's or
  // current default workspace as isolated probe context; OpenClaw owns any
  // workspace choice and persistence after the live completion succeeds.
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

  // Guarded mode turns automatic discovery into an explicit ask; declining it
  // routes straight to the manual provider picker without any scanning.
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
      await prompter.note(t("wizard.guided.foundNothing"), t("wizard.guided.detectedTitle"));
      if (detection.recommendedInstalls.length > 0) {
        const recommendedInstalls = detection.recommendedInstalls.map((install) =>
          t("wizard.guided.recommendedInstall", {
            label: install.label,
            hint: install.hint,
            website: install.website,
          }),
        );
        await prompter.note(
          recommendedInstalls.join("\n"),
          t("wizard.guided.recommendedInstallsTitle"),
        );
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
      // The quip claims "this machine"; remote detection runs gateway-side.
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
    // Declined discovery: build the manual picker from config/manifests only.
    const { listManualSetupInferenceDetection } =
      await import("../system-agent/setup-inference.js");
    detection = await listManualSetupInferenceDetection();
  }

  const resultLines = await runManualStage({
    detection,
    ...(wantsDiscovery
      ? {
          refreshSavedCandidates: async () =>
            (
              await import("../system-agent/setup-inference-detect.js")
            ).listSavedSetupInferenceRetryCandidates(setupAgentId),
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
    // A verified existing route may need no config write. Claim before provisioning
    // even when activation's commit callback did not run.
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
      prompter,
      runtime,
      ...(handoffAgentId ? { agentId: handoffAgentId } : {}),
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

  // Setup apply installs and restarts the machine-level Gateway service.
  // A configured install re-running onboarding is a verification pass — it
  // must never bounce a live gateway as a side effect of accepting defaults.
  // A durable pending receipt proves a previous activation belonged to unfinished
  // onboarding; authored model-only configs without that receipt stay untouched.
  const alreadyConfigured =
    localSetup?.status !== "pending" && Boolean(detection?.setupComplete || existingConfig.gateway);
  // Something other than this terminal keeps the Gateway alive after onboarding exits.
  let gatewayRunsWithoutTerminal = false;
  // True when this run applied a fresh setup whose finalizer left no persistent
  // Gateway service running (declined or unavailable) — the handoff then starts a
  // foreground Gateway, because the browser/hatch lanes expect a live Gateway.
  let freshSetupWithoutService = false;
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
    if (firstAgent) {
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
    // Every interactive guided lane must ask before installing the persistent
    // Gateway service. Previously only Quick start collected this choice, so
    // Custom setup reached the shared finalizer with an undefined installDaemon
    // and installed the background service unasked (#215158).
    const canKeepGatewayRunning =
      !skippedInference && (await canOfferGatewayServiceForOnboarding());
    const keepGatewayRunning =
      canKeepGatewayRunning &&
      (await prompter.confirm({
        message: t("wizard.guided.quickstartKeepRunningQuestion"),
        initialValue: true,
      }));
    // Announced default: apply the same setup plan the conversational "yes"
    // would, then hand off to the hatch instead of parking in the OpenClaw chat.
    const applyProgress = prompter.progress(t("wizard.guided.settingUp"));
    let failureTitle = t("wizard.guided.setupFailed");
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
      // Inference can materialize a roster before setup applies the workspace;
      // the pending receipt remains the authority for that approved write.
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
            ...(skippedInference || (quickstart && !keepGatewayRunning)
              ? { installDaemon: false }
              : quickstart
                ? {}
                : // Custom guided setup hands the finalizer its explicit service
                  // choice so the shared quickstart default never installs unasked.
                  { installDaemon: keepGatewayRunning }),
            runtime,
          },
          localSetup?.status === "pending"
            ? { beforePersistentApply: assertLocalSetupEffects }
            : undefined,
        ),
      );
      applyProgress.stop();
      if (applied.lines.length > 0) {
        await prompter.note(applied.lines.join("\n"), t("wizard.guided.localSetupTitle"));
      }
      if (!applied.workspaceReady) {
        failureTitle = t("wizard.guided.workspaceSetupFailed");
        throw new Error(
          "The agent workspace could not be prepared. Retry onboarding to finish setup.",
        );
      }
      const gateway = applied.gateway;
      if (gateway.status === "failed") {
        failureTitle = t("wizard.guided.gatewaySetupFailed");
        throw new Error(gateway.error);
      }
      gatewayRunsWithoutTerminal =
        gateway.status === "skipped" ? gateway.reason === "external" : keepGatewayRunning;
      freshSetupWithoutService = gateway.status === "skipped" && gateway.reason !== "external";
      // Accepted one-shot setup exception: record completion after Gateway startup.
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
      applyProgress.stop(failureTitle);
      if (teamCoordinatorId) {
        throw new Error(
          `Onboarding did not complete: ${error instanceof Error ? error.message : String(error)} Run \`openclaw agents list\` to inspect the roster, then retry with the same --workspace after resolving the error.`,
          { cause: error },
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
    // Import destinations come from the final persisted agent workspace. Importing
    // before setup apply strands memories when first run specifies --workspace.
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
  if (!gatewayRunsWithoutTerminal && (quickstart || freshSetupWithoutService)) {
    // Fresh guided setups that ended without a persistent Gateway service (service
    // declined or unavailable) need the foreground Gateway handoff — the
    // browser/hatch lanes expect a live Gateway. Configured reruns and externally
    // supervised installs keep their existing browser/hatch handoff.
    await prompter.outro(t("wizard.guided.setupDone"));
    return {
      next: "foreground-gateway",
      ...(handoffAgentId ? { agentId: handoffAgentId } : {}),
    };
  }
  if (opts.skipUi === true) {
    await prompter.outro(t("wizard.guided.complete"));
    return null;
  }
  if (opts.tui !== true) {
    const { runBrowserHatchHandoff } = await import("./onboard-browser-handoff.js");
    const handoff = await runBrowserHatchHandoff({
      config: persistedConfig,
      prompter,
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
  // The TUI opens the configured default agent/workspace; on a configured
  // rerun that is the persisted default, not the --workspace probe context.
  return {
    workspace: hatchWorkspace,
    next: "hatch",
    local: alreadyConfigured,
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
