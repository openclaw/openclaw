import { sanitizeTerminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { getTerminalTableWidth, renderTable } from "../../../packages/terminal-core/src/table.js";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import { readSessionSqliteMigrationStatus } from "../../commands/doctor-session-sqlite-warnings.js";
import { collectNodeRuntimeFindings } from "../../commands/node-runtime-diagnostics.js";
import {
  formatUpdateAvailableHint,
  formatUpdateOneLiner,
  resolveStatusRegistryUpdateChannel,
  resolveUpdateAvailability,
  toPublicUpdateCheckResult,
  type GitUpdateAvailabilitySource,
} from "../../commands/status.update.js";
import { readSourceConfigBestEffort } from "../../config/config.js";
import { applyImplicitAgentRosterDefaults } from "../../config/implicit-agent-roster.js";
import { formatConfigIssueLines } from "../../config/issue-format.js";
import { isDefaultInstallIdentity, resolveIsNixMode } from "../../config/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { validateConfigObjectRaw } from "../../config/validation-core.js";
import {
  auditGatewayServiceConfig,
  type ServiceDefinitionDrift,
} from "../../daemon/service-audit.js";
import { resolveGatewayService } from "../../daemon/service.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import {
  formatDeferredPluginMigration,
  readDeferredPluginMigrationsAsync,
} from "../../infra/deferred-plugin-migrations.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { readGatewayLastInstallationReplacementAsync } from "../../infra/gateway-boot-lifecycle.js";
import { resolveLoadedCommitHash } from "../../infra/git-commit.js";
import { withSqliteDatabaseAdmissionWait } from "../../infra/sqlite-worker-database-admission-relay.js";
import {
  channelToNpmTag,
  normalizeUpdateChannel,
  resolveUpdateChannelDisplay,
  type UpdateChannel,
} from "../../infra/update-channels.js";
import {
  checkUpdateStatus,
  formatGitInstallLabel,
  type UpdateCheckResult,
} from "../../infra/update-check.js";
import { projectUpdateRunHistory } from "../../infra/update-run-history-projection.js";
import { renderUpdateRunSummary } from "../../infra/update-run-notice.js";
import { formatUpdateRunOmittedSteps } from "../../infra/update-run-omission.js";
import { formatUpdateOwedStep } from "../../infra/update-run-owed-step.js";
import { readUpdateRunReportHealth } from "../../infra/update-run-report-health.js";
import {
  formatUpdateStatusInspectionError,
  readUpdateRunStatusWithOwedSteps,
} from "../../infra/update-run-status.js";
import { updateRunWarningMessages } from "../../infra/update-run-step.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { defaultRuntime } from "../../runtime.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { withArtifactPreservingStateSnapshot } from "../../state/openclaw-state-inspection-snapshot.js";
import {
  readUpdateChannelContext,
  reconcileUpdateChannelIdentity,
} from "../../update/channel-context.js";
import { resolveServingBuild } from "../../update/installation-identity.js";
import { canWriteUpdatePackage } from "../../update/package-write-access.js";
import { resolveSafeTimeoutDelayMs } from "../../utils/timer-delay.js";
import { formatCliCommand } from "../command-format.js";
import { parseUpdateTimeoutMs, resolveUpdateRoot, type UpdateStatusOptions } from "./shared.js";
import { readUpdateRecoverySetStatus } from "./status-recovery.js";
import { inspectUpdateReleaseStatus, readSelectedUpdateRelease } from "./status-releases.js";
import { readUpdateChannelConfig } from "./update-command-config.js";
import { withUpdateDatabaseEngine } from "./update-command-database-engine.js";
import { resolveRefusedRestartRecovery } from "./update-refused-restart-recovery.js";

export async function updateStatusCommand(opts: UpdateStatusOptions): Promise<void> {
  const checkTimeoutMs = parseUpdateTimeoutMs(opts.timeout);
  // --timeout bounds update checks; a short network budget must not discard local history.
  const timeoutMs = resolveSafeTimeoutDelayMs(Math.max(30_000, checkTimeoutMs ?? 0));
  const scope = new AsyncWorkScope();
  const timer = setTimeout(
    () => scope.beginClose(new Error(`Update status timed out after ${timeoutMs / 1000} seconds`)),
    timeoutMs,
  );
  try {
    await withSqliteDatabaseAdmissionWait(
      { deadlineAtMs: Date.now() + timeoutMs, assertActive: () => scope.signal.throwIfAborted() },
      () =>
        scope.run(() =>
          withArtifactPreservingStateSnapshot(scope.signal, () =>
            inspectUpdateStatus(opts, scope.signal, timeoutMs, checkTimeoutMs),
          ),
        ),
    );
  } finally {
    clearTimeout(timer);
    scope.beginClose();
  }
}

async function inspectUpdateStatus(
  opts: UpdateStatusOptions,
  signal: AbortSignal,
  timeoutMs: number,
  checkTimeoutMs: number | undefined,
): Promise<void> {
  const inspectionErrors: { section: string; message: string }[] = [];
  type RunStatus = Awaited<ReturnType<typeof readUpdateRunStatusWithOwedSteps>>;
  let retainedRunStatus: RunStatus | undefined;
  const readRunStatus = async (): Promise<RunStatus> => {
    // Keep completed history if optional enrichment outlives either enclosing deadline race.
    retainedRunStatus = await readUpdateRunStatusWithOwedSteps((status) => {
      retainedRunStatus = status;
    });
    return retainedRunStatus;
  };
  const deadline = performance.now() + timeoutMs;
  // RPC and child-process timeouts require integer milliseconds; a fractional
  // remainder is rejected by the channels.status schema (`at /timeoutMs: must be integer`).
  const remainingMs = () => Math.max(1, Math.ceil(deadline - performance.now()));
  const inspect = async <T>(
    section: string,
    operation: () => T | Promise<T>,
    fallback: T,
    onError?: (message: string) => void,
  ): Promise<T> => {
    try {
      signal.throwIfAborted();
      return await racePromiseWithAbortSignal(
        Promise.resolve().then(operation),
        signal,
        (aborted) => aborted.reason,
      );
    } catch (error) {
      const message = sanitizeTerminalText(
        redactSensitiveText(formatUpdateStatusInspectionError(error), { mode: "tools" }),
      );
      inspectionErrors.push({ section, message });
      onError?.(message);
      return fallback;
    }
  };

  const [root, initialConfig, runtimeFindings] = await Promise.all([
    inspect<string | null>("installation root", resolveUpdateRoot, null),
    inspect("configuration", () => readUpdateChannelConfig(false, { dryRun: true }), undefined),
    inspect("Node runtime", collectNodeRuntimeFindings, []),
  ]);
  const config = initialConfig
    ? initialConfig.configSnapshot.sourceConfig
    : await inspect<OpenClawConfig>("configuration", readSourceConfigBestEffort, {});
  const configValidated = initialConfig?.configSnapshot.valid === true;
  const migrationWarningErrors: string[] = [];
  const databaseInspectionPromise = inspect(
    "state database",
    () =>
      withUpdateDatabaseEngine(process.env, async () => ({
        // Start every database reader in the selected scope, but retain each result independently
        // so a stalled migration reader cannot discard completed history or recovery information.
        status: Promise.all([
          inspect<RunStatus>("update history", readRunStatus, {
            runStatusError: "Update history inspection unavailable",
          }),
          inspect<Awaited<ReturnType<typeof readUpdateRecoverySetStatus>>>(
            "recovery sets",
            () => readUpdateRecoverySetStatus(),
            { recoverySetsError: "Recovery set inspection unavailable" },
          ),
          config.gateway?.mode === "remote"
            ? undefined
            : inspect(
                "previous Gateway shutdown",
                readGatewayLastInstallationReplacementAsync,
                undefined,
              ),
        ]),
        warnings: Promise.all([
          inspect(
            "migration warnings",
            () => readDeferredPluginMigrationsAsync(),
            [],
            (message) => {
              migrationWarningErrors[0] = message;
            },
          ),
          inspect(
            "migration warnings",
            () => readSessionSqliteMigrationStatus(),
            undefined,
            (message) => {
              migrationWarningErrors[1] = message;
            },
          ),
        ]),
      })).catch((error: unknown) => {
        const message = sanitizeTerminalText(
          redactSensitiveText(formatUpdateStatusInspectionError(error), { mode: "tools" }),
        );
        inspectionErrors.push({ section: "state database", message });
        migrationWarningErrors[0] = message;
        return {
          status: Promise.all([
            Promise.resolve({ runStatusError: message }),
            inspect(
              "recovery sets",
              () =>
                readUpdateRecoverySetStatus(async () => {
                  throw new Error(message);
                }),
              { recoverySetsError: "Recovery set inspection unavailable" },
            ),
            Promise.resolve(undefined),
          ]),
          warnings: Promise.resolve([[], undefined] as const),
        };
      }),
    undefined,
    (message) => {
      migrationWarningErrors[0] = message;
    },
  );
  // Target eligibility must not wait for history or Gateway enrichment; share
  // this selected-release observation with the later resident status projection.
  let selectedReleaseFailed = false;
  const selectedReleasePromise = inspect(
    "resident release",
    readSelectedUpdateRelease,
    undefined,
    () => {
      selectedReleaseFailed = true;
    },
  );
  const channelContext = root
    ? await inspect(
        "serving installation",
        () =>
          readUpdateChannelContext({
            root,
            timeoutMs: Math.min(checkTimeoutMs ?? Infinity, remainingMs()),
          }),
        undefined,
      )
    : undefined;
  const currentVersion = channelContext ? channelContext.currentVersion : null;
  const configChannel = normalizeUpdateChannel(config.update?.channel);

  let updateInspectionError: string | undefined;
  let resolvedChannel: UpdateChannel | null | undefined;
  let update: UpdateCheckResult = channelContext
    ? await inspect<UpdateCheckResult>(
        "installation",
        () =>
          checkUpdateStatus({
            root: channelContext.root,
            timeoutMs: Math.min(checkTimeoutMs ?? Infinity, remainingMs()),
            signal,
            fetchGit: true,
            preparationSourceRoot: root ?? undefined,
            useDetachedDevUpstream: configChannel === "dev",
            includeRegistry: true,
            resolveRegistryChannel: (identity) => {
              if (!configValidated) {
                resolvedChannel = null;
                return null;
              }
              const reconciled = reconcileUpdateChannelIdentity(channelContext, identity);
              if (reconciled.error) {
                updateInspectionError = reconciled.error;
                resolvedChannel = null;
                return null;
              }
              resolvedChannel = resolveStatusRegistryUpdateChannel({
                configChannel,
                currentVersion,
                ...reconciled.identity,
              });
              return resolvedChannel;
            },
          }),
        {
          root: channelContext.root,
          installKind: channelContext.installKind,
          packageManager: "unknown",
        },
        (message) => {
          updateInspectionError = message;
        },
      )
    : { root, installKind: "unknown" as const, packageManager: "unknown" as const };
  if (channelContext) {
    const reconciled = reconcileUpdateChannelIdentity(channelContext, update);
    if (reconciled.error) {
      updateInspectionError ??= reconciled.error;
      update = {
        root: channelContext.root,
        installKind: channelContext.installKind,
        packageManager: "unknown",
      };
    }
  }
  const inspectionError =
    updateInspectionError ??
    update.git?.error ??
    (resolvedChannel === "dev" && update.git?.fetchOk === false
      ? "The Git update source could not be fetched. Check repository access and retry update status."
      : undefined);
  if (inspectionError) {
    update = { ...update, error: { status: "failed", message: inspectionError } };
  }

  const gitTargetChannel = configValidated ? resolvedChannel : null;

  const selectedInspection = await selectedReleasePromise;
  const selectedRelease = selectedInspection?.release;
  const git = update.git;
  const currentSha = git?.sha;
  const preferredTarget =
    update.installKind === "git" &&
    !update.error &&
    !selectedReleaseFailed &&
    git &&
    currentSha &&
    git.dirty === false &&
    (gitTargetChannel === "stable" || gitTargetChannel === "beta")
      ? await inspect(
          "Git target",
          () =>
            import("../../infra/update-runner-git-target.js").then(
              ({ readPreferredGitChannelTarget }) =>
                readPreferredGitChannelTarget({
                  root: git.root,
                  sourceFallback: root ?? undefined,
                  sha: currentSha,
                  channel: gitTargetChannel,
                  currentVersion,
                  selectedVersion: selectedRelease?.version,
                  signal,
                  timeoutMs: Math.min(checkTimeoutMs ?? Infinity, remainingMs()),
                }),
            ),
          undefined,
        )
      : undefined;

  const observedOwner = channelContext?.installation;
  const qualifiedSelection = selectedInspection?.selection;
  const comparisonSha = preferredTarget
    ? resolveServingBuild(observedOwner, {
        selection: qualifiedSelection
          ? { ...qualifiedSelection, sha: git?.builtSha ?? null }
          : undefined,
        // Match preparation's artifact resolver, including genuine source execution fallback.
        loadedSha:
          !qualifiedSelection && (!observedOwner || observedOwner.isCurrentProcess)
            ? resolveLoadedCommitHash()
            : null,
      }).sha
    : undefined;

  const availabilitySource: GitUpdateAvailabilitySource | undefined =
    update.installKind === "git" && (gitTargetChannel === "stable" || gitTargetChannel === "beta")
      ? preferredTarget
        ? {
            target: preferredTarget,
            eligible: preferredTarget.eligible,
            comparisonSha,
          }
        : null
      : update.installKind === "git" && gitTargetChannel === "dev"
        ? "dev"
        : update.installKind === "git" && gitTargetChannel == null
          ? null
          : undefined;
  const updateAvailability = resolveUpdateAvailability(update, currentVersion, availabilitySource);

  const channelError = updateInspectionError ?? update.git?.error ?? update.error?.message;
  const channelInfo =
    !channelContext && !configChannel
      ? { channel: null, source: "unknown", label: "unknown (serving installation unavailable)" }
      : resolveUpdateChannelDisplay({
          configChannel,
          currentVersion,
          installKind:
            updateInspectionError && channelContext
              ? channelContext.installKind
              : update.installKind,
          installError: update.error?.message,
          gitTag: update.git?.tag ?? null,
          gitBranch: update.git?.branch ?? null,
          gitError: channelError,
          gitIdentityKnown: updateInspectionError ? undefined : update.git?.identityKnown,
        });
  const channelLabel = channelInfo.label;
  const channelDisplaysInspectionError =
    Boolean(channelContext || configChannel) &&
    channelInfo.source === "unknown" &&
    channelError !== undefined &&
    channelError === update.error?.message;

  let immutableCoverage;
  let immutableCoverageLines: string[] = [];
  if (update.immutable) {
    try {
      const coverage = await inspect(
        "immutable coverage",
        async () => {
          const { inspectImmutableUpdateCoverage, formatImmutableUpdateCoverage } =
            await import("../../infra/update-immutable-inspection.js");
          const value = await inspectImmutableUpdateCoverage({ root: update.immutable!.root });
          return { value, lines: formatImmutableUpdateCoverage(value) };
        },
        undefined,
      );
      if (!coverage) {
        throw new Error("Immutable coverage inspection unavailable");
      }
      immutableCoverage = coverage.value;
      immutableCoverageLines = coverage.lines;
    } catch (error) {
      immutableCoverageLines = [`Immutable coverage unavailable: ${formatErrorMessage(error)}`];
    }
  }

  const databaseInspection = await databaseInspectionPromise;
  const [inspectedRunStatus, recoveryStatus, replacement] = databaseInspection
    ? await databaseInspection.status
    : ([
        { runStatusError: "Update history inspection unavailable" },
        { recoverySetsError: "Recovery set inspection unavailable" },
        undefined,
      ] as const);
  const runStatus = retainedRunStatus ?? inspectedRunStatus;
  const activeRun = "activeRun" in runStatus ? runStatus.activeRun : undefined;
  const progressUnavailable =
    "runStatusPending" in runStatus && runStatus.runStatusPending === "offline-maintenance";
  const updateInProgress =
    !("runStatusError" in runStatus) && activeRun && !runStatus.staleRun && !runStatus.abandonedRun;

  const safeMessage = (message: string) =>
    sanitizeTerminalText(redactSensitiveText(message, { mode: "tools" }));
  const printWarning = (message: string) => defaultRuntime.log(theme.warn(message));
  const configValidation = validateConfigObjectRaw(applyImplicitAgentRosterDefaults(config));
  const snapshotIssues =
    initialConfig?.configSnapshot.valid === false ? initialConfig.configSnapshot.issues : [];
  const configIssues = [...snapshotIssues, ...(configValidation.ok ? [] : configValidation.issues)];
  const configWarnings =
    configIssues.length || initialConfig?.configSnapshot.valid === false
      ? [
          ...new Set(
            [
              ...(configIssues.length
                ? formatConfigIssueLines(configIssues, "", { normalizeRoot: true })
                : ["Configuration could not be validated."]),
              "Run openclaw doctor --fix to repair the configuration.",
            ].map(safeMessage),
          ),
        ]
      : [];
  const lastGatewayInstallationReplacement = replacement
    ? { ...replacement, reason: safeMessage(replacement.reason) }
    : undefined;
  let serviceDefinition: { drift: ServiceDefinitionDrift[]; warnings: string[] } | undefined;
  if (
    config.gateway?.mode !== "remote" &&
    isDefaultInstallIdentity(process.env) &&
    !resolveIsNixMode(process.env)
  ) {
    try {
      const command = await inspect(
        "service command",
        () =>
          resolveGatewayService().readCommand(process.env, {
            requireEffective: true,
            timeoutMs: remainingMs(),
          }),
        null,
        (message) => {
          serviceDefinition = {
            drift: [],
            warnings: [safeMessage(`Service definition inspection failed: ${message}`)],
          };
        },
      );
      if (command) {
        const audit = await inspect(
          "service definition",
          () => auditGatewayServiceConfig({ env: process.env, command, timeoutMs: remainingMs() }),
          undefined,
        );
        if (!audit) {
          throw new Error("Service definition inspection unavailable");
        }
        serviceDefinition = {
          drift: audit.definitionDrift ?? [],
          warnings: [
            ...(audit.definitionDrift ?? []).map((fact) => fact.message),
            ...(audit.definitionDriftError ? [audit.definitionDriftError] : []),
          ].map(safeMessage),
        };
      }
    } catch (error) {
      serviceDefinition = {
        drift: [],
        warnings: [
          safeMessage(`Service definition inspection failed: ${formatErrorMessage(error)}`),
        ],
      };
    }
  }
  const [pendingMigrations, sessionMigration] = databaseInspection
    ? await databaseInspection.warnings
    : [[], undefined];
  const migrationWarnings = [
    ...pendingMigrations.map((pending) =>
      formatDeferredPluginMigration(
        pending,
        updateInProgress ? { ...process.env, OPENCLAW_UPDATE_IN_PROGRESS: "1" } : process.env,
      ),
    ),
    ...(sessionMigration?.warnings ?? []),
  ].map(safeMessage);
  const historicalMigrationNotices = (sessionMigration?.historicalNotices ?? []).map(safeMessage);
  const migrationWarningsError = migrationWarningErrors.filter(Boolean).join("\n");
  const { releaseStatus, packageActivation, packageActivationError, packageReleases, releaseRows } =
    await inspectUpdateReleaseStatus({
      root,
      registryScope: channelContext?.installation ? "installation" : "cli",
      selectedRelease: selectedReleasePromise,
      config,
      update,
      progressUnavailable,
      inspect,
      remainingMs,
      safeMessage,
    });

  if (opts.json) {
    const publicUpdate = toPublicUpdateCheckResult(update);
    defaultRuntime.writeJson({
      update: preferredTarget
        ? {
            ...publicUpdate,
            git: {
              ...publicUpdate.git,
              preferredTarget: {
                channel: preferredTarget.channel,
                tag: preferredTarget.tag,
                sha: preferredTarget.sha,
              },
            },
          }
        : publicUpdate,
      currentVersion,
      channel: {
        value: channelInfo.channel,
        source: channelInfo.source,
        label: channelLabel,
        config: configChannel,
      },
      availability: updateAvailability,
      ...(releaseStatus ? { releaseStatus } : {}),
      ...(immutableCoverage ? { immutableCoverage } : {}),
      ...(update.immutable && !immutableCoverage
        ? { immutableCoverageError: immutableCoverageLines[0] }
        : {}),
      ...(runtimeFindings.length > 0 ? { runtimeFindings } : {}),
      ...(serviceDefinition ? { serviceDefinition } : {}),
      ...(lastGatewayInstallationReplacement ? { lastGatewayInstallationReplacement } : {}),
      ...(migrationWarnings.length > 0 ? { migrationWarnings } : {}),
      ...(historicalMigrationNotices.length > 0 ? { historicalMigrationNotices } : {}),
      ...(migrationWarningsError ? { migrationWarningsError } : {}),
      ...runStatus,
      ...(packageActivation ? { packageActivation } : {}),
      ...(packageReleases.length ? { packageReleases } : {}),
      ...(packageActivationError ? { packageActivationError } : {}),
      ...recoveryStatus,
      ...(configWarnings.length > 0 ? { configWarnings } : {}),
      ...(inspectionErrors.length > 0 ? { inspectionErrors } : {}),
    });
    return;
  }

  const packageRoot = update.root ?? root;
  const packageNotWritable =
    packageRoot !== null && !(await canWriteUpdatePackage(packageRoot, update.installKind));
  const automaticUpdateHint =
    packageNotWritable && channelInfo.channel
      ? `Automatic core updates cannot apply: the package is not writable by the service account. Run: sudo openclaw update --yes --tag ${channelToNpmTag(channelInfo.channel)}`
      : null;

  const displayedRun = activeRun ?? ("lastRun" in runStatus ? runStatus.lastRun : undefined);
  const currentRunHealth =
    displayedRun?.status === "failed"
      ? await inspect(
          "Gateway health",
          () => readUpdateRunReportHealth(displayedRun.verification, { timeoutMs: remainingMs() }),
          undefined,
        )
      : undefined;
  const gitLabel = formatGitInstallLabel(update);
  const releaseSummary =
    releaseStatus?.notice ??
    (releaseStatus?.trial && ["pending", "trial", "restoring"].includes(releaseStatus.trial.phase)
      ? `release ${releaseStatus.trial.version} · ${releaseStatus.trial.phase}`
      : undefined);
  const inspectionErrorDisplayed =
    Boolean(update.error) &&
    (channelDisplaysInspectionError ||
      (releaseSummary === undefined && !activeRun && !progressUnavailable));
  const updateLine =
    releaseSummary ??
    (channelDisplaysInspectionError
      ? "unavailable"
      : formatUpdateOneLiner(update, currentVersion, availabilitySource).replace(
          /^Update:\s*/i,
          "",
        ));
  const tableWidth = getTerminalTableWidth();
  const installLabel =
    update.installKind === "host"
      ? (update.installOwner?.displayName ?? "host-managed")
      : update.installKind === "immutable"
        ? `immutable (${update.immutable?.root ?? update.root ?? "unknown"})`
        : update.installKind === "git"
          ? `git (${update.root ?? "unknown"})`
          : update.installKind === "package"
            ? update.packageManager
            : "unknown";

  const immutable = update.immutable;
  const activation = immutable?.activation;
  const lastActivation = immutable?.lastActivation;
  const verifiedGateway = lastActivation?.gateway;
  const rows = [
    { Item: "Install", Value: installLabel },
    { Item: "Channel", Value: safeMessage(channelLabel) },
    ...releaseRows,
    ...(immutable
      ? [
          {
            Item: "Immutable activation",
            Value: activation
              ? `pending recovery · ${activation.phase} (${activation.operationId})`
              : immutable.activationEnabled
                ? "enabled"
                : "preparation only",
          },
        ]
      : []),
    ...(activation?.failure ? [{ Item: "Immutable failure", Value: activation.failure }] : []),
    ...(activation?.recoveryCommand
      ? [{ Item: "Recovery command (external Node)", Value: activation.recoveryCommand }]
      : []),
    ...(lastActivation
      ? [
          {
            Item: "Last immutable activation",
            Value: `${lastActivation.outcome === "succeeded" ? "accepted" : "restored"} · ${lastActivation.selectedSha} · verified ${new Date(lastActivation.verifiedAtMs).toISOString()} (${lastActivation.operationId})`,
          },
        ]
      : []),
    ...(verifiedGateway
      ? [
          {
            Item: "Last verified Gateway (historical)",
            Value: `version ${verifiedGateway.version} · build ${verifiedGateway.buildId} · PID ${verifiedGateway.pid} · boot ${verifiedGateway.bootId}`,
          },
        ]
      : []),
    ...(gitLabel ? [{ Item: "Git", Value: gitLabel }] : []),
    ...(progressUnavailable && releaseStatus?.notice
      ? [{ Item: "Release notice", Value: releaseStatus.notice }]
      : []),
    {
      Item: "Update",
      Value: progressUnavailable
        ? "progress temporarily unavailable during offline maintenance"
        : activeRun
          ? updateInProgress
            ? `in progress · ${activeRun.phase}`
            : "needs attention · see run details below"
          : updateAvailability.available && !releaseStatus?.notice && !releaseStatus?.trial
            ? theme.warn(`available · ${updateLine}`)
            : updateLine,
    },
  ];

  defaultRuntime.log(theme.heading("OpenClaw update status"));
  defaultRuntime.log("");
  for (const finding of runtimeFindings) {
    const color =
      finding.severity === "error"
        ? theme.error
        : finding.severity === "warning"
          ? theme.warn
          : theme.muted;
    defaultRuntime.log(color(finding.message));
    if (finding.fixHint) {
      defaultRuntime.log(finding.fixHint);
    }
    defaultRuntime.log("");
  }
  defaultRuntime.log(
    renderTable({
      width: tableWidth,
      columns: [
        { key: "Item", header: "Item", minWidth: 10 },
        { key: "Value", header: "Value", flex: true, minWidth: 24 },
      ],
      rows,
    }).trimEnd(),
  );
  defaultRuntime.log("");

  for (const line of immutableCoverageLines) {
    defaultRuntime.log(safeMessage(line));
  }

  if (lastGatewayInstallationReplacement) {
    const { reason, completedAtMs } = lastGatewayInstallationReplacement;
    defaultRuntime.log(
      `Previous Gateway installation replacement (${new Date(completedAtMs).toISOString()}): ${reason}`,
    );
    defaultRuntime.log("");
  }
  for (const warning of serviceDefinition?.warnings ?? []) {
    printWarning(`Warning: ${warning}`);
  }

  for (const warning of migrationWarnings) {
    printWarning(`Warning: ${warning}`);
  }
  for (const notice of historicalMigrationNotices) {
    defaultRuntime.log(theme.muted(`Past session import: ${notice}`));
  }
  if (migrationWarningsError) {
    printWarning(`Pending migration status unavailable: ${migrationWarningsError}`);
  }
  if (
    migrationWarnings.length > 0 ||
    historicalMigrationNotices.length > 0 ||
    migrationWarningsError
  ) {
    defaultRuntime.log("");
  }
  for (const error of inspectionErrors) {
    if (
      inspectionErrorDisplayed &&
      update.error &&
      error.message === safeMessage(update.error.message)
    ) {
      continue;
    }
    printWarning(`${error.section} unavailable: ${error.message}`);
  }
  // Resident and active-run summaries take precedence in the Update row, but
  // must not hide an independently failed inspection.
  if (update.error && !inspectionErrorDisplayed) {
    const message = safeMessage(update.error.message);
    if (!inspectionErrors.some((error) => error.message === message)) {
      printWarning(`Update inspection unavailable: ${message}`);
    }
  }

  if ("runReconciliationError" in runStatus) {
    printWarning(`Update run reconciliation failed: ${runStatus.runReconciliationError}`);
    defaultRuntime.log("");
  }
  if ("runStatusError" in runStatus) {
    printWarning(`Update run status unavailable: ${runStatus.runStatusError}`);
    defaultRuntime.log("");
  } else {
    const { lastRun, staleRun, abandonedRun, advisories, owedSteps } = runStatus;
    const run = activeRun ?? lastRun;
    for (const advisory of advisories ?? []) {
      defaultRuntime.log(advisory.message);
    }
    if (run) {
      if (!activeRun) {
        defaultRuntime.log(
          `Last recorded update (${new Date(run.createdAtMs).toISOString()}, historical):`,
        );
      }
      if (staleRun) {
        defaultRuntime.log(`Update ${run.runId}: ${staleRun.guidance}`);
      }
      if (abandonedRun) {
        defaultRuntime.log(
          `Abandoned update detected; the Gateway will reconcile its recorded outcome. Stop the Gateway first (${formatCliCommand("openclaw gateway stop --force")}), then run ${formatCliCommand("openclaw update repair")} to reconcile it now.`,
        );
      }
      // A refused restart on a Gateway that is not responding has a recovery verified against
      // the live service just now; name it as the next step, not as saved triage advice.
      const refusedRestartRecovery =
        currentRunHealth?.kind === "unavailable"
          ? await inspect(
              "refused restart recovery",
              () => resolveRefusedRestartRecovery({ run, activeRoot: update.root }),
              undefined,
            )
          : undefined;
      const summary = renderUpdateRunSummary(
        refusedRestartRecovery
          ? { ...run, origin: { ...run.origin, nextAction: refusedRestartRecovery } }
          : run,
      );
      const historical =
        currentRunHealth?.kind === "responding"
          ? projectUpdateRunHistory(run, currentRunHealth)
          : null;
      if (!abandonedRun && !staleRun) {
        defaultRuntime.log(historical ?? summary);
      }
      for (const warning of updateRunWarningMessages(run.steps)) {
        printWarning(safeMessage(`Warning: ${warning}`));
      }
      const omission = historical ? formatUpdateRunOmittedSteps(run.steps) : undefined;
      for (const line of historical && omission ? [omission] : []) {
        defaultRuntime.log(line);
      }
      defaultRuntime.log("");
    }
    for (const step of owedSteps ?? []) {
      printWarning(safeMessage(`Warning: ${formatUpdateOwedStep(step)}`));
    }
  }

  if ("recoverySetsError" in recoveryStatus) {
    printWarning(
      safeMessage(`Update recovery sets unavailable: ${recoveryStatus.recoverySetsError}`),
    );
    defaultRuntime.log("");
  } else {
    for (const set of recoveryStatus.recoverySets) {
      if (set.status === "incomplete" || set.status === "unreadable" || set.status === "warning") {
        defaultRuntime.log(`Update capture: ${set.status}`);
        defaultRuntime.log(safeMessage(set.directory));
      } else {
        const label = set.status === "manual" ? "Doctor capture" : "Update recovery set";
        defaultRuntime.log(safeMessage(`${label} ${set.runId}: ${set.status}`));
        defaultRuntime.log(safeMessage(set.manifestPath));
      }
      defaultRuntime.log(safeMessage(set.message));
      defaultRuntime.log(safeMessage(`Next action: ${set.nextAction}`));
      defaultRuntime.log("");
    }
  }

  const updateHint =
    automaticUpdateHint ??
    (activeRun || progressUnavailable || releaseStatus?.notice
      ? null
      : formatUpdateAvailableHint(update, currentVersion, availabilitySource));
  if (updateHint) {
    printWarning(updateHint);
  }
  for (const warning of configWarnings) {
    printWarning(`Warning: ${warning}`);
  }
}
