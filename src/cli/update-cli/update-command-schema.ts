import path from "node:path";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import type { LegacyConfigUpdatePlan } from "../../commands/doctor/legacy-config-repair.js";
import { resolveStateDir } from "../../config/paths.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../../config/types.openclaw.js";
import { NODE_SERVICE_KIND } from "../../daemon/constants.js";
import { resolveNodeService } from "../../daemon/node-service.js";
import { mergeGatewayServiceEnv } from "../../daemon/service-env-merge.js";
import { getScopedDatabaseEngineSelection } from "../../infra/database-engine/context.js";
import { resolveDatabaseFamilyEngines } from "../../infra/database-engine/registry.js";
import { readActiveGatewayLockIdentity } from "../../infra/gateway-lock.js";
import { tryReadJson } from "../../infra/json-files.js";
import { readPackageName } from "../../infra/package-json.js";
import { checkGlobalPackageUpdateAdmission } from "../../infra/package-update-manager-preflight.js";
import { readUpdateStateSchemaVersions } from "../../infra/update-candidate-state.js";
import {
  addAgentInventoryPaths,
  listIncompleteUpdateMigrations,
  resolveAgentDirOverrideDatabasePaths,
  resolveUpdateStateContentVersion,
  resolveUpdateStateTargetVersion,
} from "../../infra/update-candidate-state.versions.js";
import type { UpdateChannel } from "../../infra/update-channels.js";
import { resolveUpdateSqlitePath } from "../../infra/update-database-path.js";
import type { DevUpdateTarget } from "../../infra/update-dev-target.js";
import type { UpdateFailureFact } from "../../infra/update-failure-facts.js";
import { canResolveRegistryVersionForPackageTarget } from "../../infra/update-global.js";
import { getUpdateRun, recordUpdateRunPhase } from "../../infra/update-run-ledger.js";
import { prepareGitCandidateNodeRuntime } from "../../infra/update-runner-git-node-preflight.js";
import { getImplicitGitDowngrade } from "../../infra/update-runner-git-target.js";
import { defaultRuntime } from "../../runtime.js";
import type { UpdateRecoveryStep } from "../../shared/update-outcome.js";
import { UPDATE_GLOBAL_PERMISSION_REASON } from "../../shared/update-outcome.js";
import type { OpenClawDatabaseSchemaPreflight } from "../../state/openclaw-database-preflight.js";
import {
  parsePackageOpenClawSchemaVersions,
  type OpenClawSchemaVersions,
} from "../../state/openclaw-schema-versions.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { gitPinDowngradeRisk } from "../../update/installation-identity.js";
import { PENDING_RELEASE_RESTART_GUIDANCE } from "../../update/serving-release.js";
import { gitTargetIsCurrent } from "../../update/target.js";
import { formatCliCommand } from "../command-format.js";
import { formatGatewayServiceRootRedirect } from "../daemon-cli/shared.js";
import { printResult } from "./progress.js";
import {
  assertReadableGitMetadata,
  checkTargetDatabaseSchemasForContexts,
  formatSchemaRefusalLines,
  hasSchemaRefusal,
  isCandidateAdmissionContextCovered,
} from "./schema-preflight.js";
import {
  DEFAULT_PACKAGE_NAME,
  resolveGitInstallDir,
  UpdatePreMutationError,
  type UpdateCommandOptions,
} from "./shared.js";
import { createUpdateConfigFailure } from "./update-command-config-failure.js";
import type { RefuseUpdate } from "./update-command-result.js";
import type { prepareUpdateCommand } from "./update-command-run.js";
import { resolvePackageRuntimePreflight } from "./update-command-runtime-preflight.js";
import type {
  ManagedServiceRootRedirect,
  PreManagedServiceStop,
} from "./update-command-service-context-types.js";
import type { resolveUpdateCommandTarget } from "./update-command-target.js";

type UpdateDryRunFailure = {
  recoverySteps?: readonly UpdateRecoveryStep[];
  reason: string;
  message: string;
  failureFacts?: readonly UpdateFailureFact[];
};

/** Render prepared preview facts without initializing runtime state. */
export async function previewUpdateCommand(params: {
  target: NonNullable<Awaited<ReturnType<typeof resolveUpdateCommandTarget>>>;
  prepared: Pick<
    Awaited<ReturnType<typeof prepareUpdateCommand>>,
    | "shouldRestart"
    | "installKind"
    | "discoveredRoot"
    | "requestedChannel"
    | "controlPlaneUpdateSentinelMeta"
    | "packageActivationNotes"
    | "nodeSecurityWarning"
  >;
  opts: UpdateCommandOptions;
  runId: string;
  invocationCwd?: string;
  updateStepTimeoutMs: number;
  preflight?: NonNullable<Awaited<ReturnType<typeof preflightUpdateCommandSchemas>>>;
  malformedConfig?: ConfigFileSnapshot;
}): Promise<void> {
  const { target, prepared, opts } = params;
  const preflight =
    params.preflight ??
    (await preflightUpdateCommandSchemas({
      ...target,
      shouldRestart: prepared.shouldRestart,
      updateStepTimeoutMs: params.updateStepTimeoutMs,
      invocationCwd: params.invocationCwd,
      packageTargetVersion: target.targetVersion ?? undefined,
      opts,
      malformedConfig: params.malformedConfig,
      expectedForeground:
        prepared.controlPlaneUpdateSentinelMeta?.completionOwner === "gateway-restart" || undefined,
    }));
  if (preflight) {
    const canReadHistory = !params.malformedConfig && Boolean(getScopedDatabaseEngineSelection());
    const run = canReadHistory ? getUpdateRun(params.runId, { env: opts.run?.env }) : undefined;
    const currentVersion = target.gitUpdateInstallation
      ? target.gitUpdateInstallation.version
      : (run?.before?.version ?? target.currentVersion);
    const gitTarget = preflight.gitTarget;
    const gitAlreadyCurrent = preflight.gitAlreadyCurrent === true && gitTarget !== undefined;
    // Explicit tags require consent before preparation's current-commit shortcut.
    const implicitCurrent = gitAlreadyCurrent && !opts.sha && !preflight.releaseTag;
    const gitDowngrade =
      !implicitCurrent && target.updateInstallKind === "git" && gitTarget?.version
        ? getImplicitGitDowngrade({
            channel: target.channel,
            explicit: Boolean(opts.sha || preflight.releaseTag),
            currentVersion,
            selectedVersion: target.selectedGitVersion,
            target: { version: gitTarget.version, sha: gitTarget.sha },
          })
        : undefined;
    if (gitDowngrade) {
      preflight.preflightFailures.push({
        reason: gitDowngrade.reason,
        message: gitDowngrade.message,
      });
      preflight.preflightNotes.push(`Would refuse update: ${gitDowngrade.message}`);
    }
    // Implicit dev may replay local commits or choose another candidate after build validation.
    const targetVersion =
      target.updateInstallKind === "git" &&
      target.channel === "dev" &&
      !opts.sha &&
      !preflight.releaseTag
        ? null
        : (gitTarget?.version ?? target.targetVersion);
    preflight.preflightNotes.push(...(prepared.packageActivationNotes ?? []));
    if (prepared.nodeSecurityWarning) {
      preflight.preflightNotes.push(`SECURITY WARNING: ${prepared.nodeSecurityWarning}`);
    }
    if (target.inspectionWarning) {
      preflight.preflightNotes.push(target.inspectionWarning);
    }
    if (
      target.packageInstallTarget &&
      !target.previewFrontend &&
      !target.packageAlreadyCurrent &&
      preflight.preflightFailures.length === 0
    ) {
      const admission = await checkGlobalPackageUpdateAdmission(
        target.packageInstallTarget,
        (await readPackageName(target.packageInstallTarget.packageRoot ?? target.root)) ??
          DEFAULT_PACKAGE_NAME,
      );
      if (admission?.stderrTail) {
        preflight.preflightFailures.push({
          reason:
            admission.name === "package-permissions"
              ? UPDATE_GLOBAL_PERMISSION_REASON
              : admission.name,
          message: admission.stderrTail,
          failureFacts: admission.failureFacts,
        });
        preflight.preflightNotes.push(`Would refuse update: ${admission.stderrTail}`);
      }
    }
    const mode = target.mode;

    const currentRelease =
      gitAlreadyCurrent || (target.previewFrontend && target.packageAlreadyCurrent);
    const actions: string[] = [];
    if (prepared.requestedChannel && prepared.requestedChannel !== target.storedChannel) {
      actions.push(`Persist update.channel=${prepared.requestedChannel} in config`);
    }
    if (target.switchToGit) {
      actions.push("Switch install mode from package to git checkout (dev channel)");
    } else if (target.switchToPackage) {
      actions.push(
        `Switch from Git to a separate package release (${target.packageInstallSpec ?? target.tag})`,
      );
    } else if (target.updateInstallKind === "git") {
      actions.push(
        gitAlreadyCurrent
          ? `Core Git commit ${gitTarget.sha} is already current; check for plugin updates on the serving release`
          : opts.sha
            ? gitTarget?.sha
              ? `Use Git commit ${gitTarget.sha}; build and run doctor only if a new core release is needed`
              : "Resolve the requested Git commit before preparing the release"
            : preflight.releaseTag
              ? `Select Git release ${preflight.releaseTag}`
              : gitDowngrade
                ? `Keep the serving Git release. ${gitDowngrade.nextAction}`
                : `Run git update flow on channel ${target.channel} (fetch/rebase/build/doctor)`,
      );
    } else if (currentRelease) {
      actions.push(
        `Core ${target.currentVersion} is already current; check for plugin updates on the serving release`,
      );
    } else if (target.previewFrontend) {
      actions.push(
        `Prepare package release ${target.packageInstallSpec ?? target.tag} beside the serving release`,
      );
    } else if (target.packageAlreadyCurrent) {
      actions.push(
        `Refresh package install with spec ${target.packageInstallSpec ?? target.tag}; current version already matches ${target.targetVersion}`,
      );
    } else {
      actions.push(
        `Run global package manager update with spec ${target.packageInstallSpec ?? target.tag}`,
      );
    }
    if ((!currentRelease || gitAlreadyCurrent) && !gitDowngrade) {
      actions.push(
        currentRelease
          ? "Run plugin update sync on the serving release"
          : opts.sha
            ? "Run plugin update sync even if the current core is retained"
            : "Run plugin update sync after core update",
        "Refresh shell completion cache (if needed)",
      );
    }
    if (!gitDowngrade) {
      const restartAction =
        gitAlreadyCurrent && target.pendingGitTrial
          ? `Defer any plugin restart to preserve the pending release. ${PENDING_RELEASE_RESTART_GUIDANCE}`
          : opts.sha
            ? "Restart the running Gateway only if core preparation or plugin maintenance requests it"
            : currentRelease
              ? "Restart the running Gateway only if plugins change"
              : "Restart gateway service and run doctor checks";
      actions.push(
        prepared.shouldRestart ? restartAction : "Skip restart (because --no-restart is set)",
      );
    }

    const notes: string[] = [...(preflight.preflightNotes ?? [])];
    if (!prepared.requestedChannel && !target.storedChannel && (opts.sha || preflight.releaseTag)) {
      notes.push("This run uses an explicit Git target; saved channel policy is unchanged.");
    }
    if (opts.tag && target.updateInstallKind === "git" && !preflight.releaseTag) {
      notes.push("Git updates use --tag only with an exact release version.");
    }
    if (target.fallbackToLatest) {
      notes.push("Beta channel resolves to latest for this run (fallback).");
    }
    if (target.managedServiceRoot && !gitDowngrade) {
      actions.push(
        `Rebind the managed Gateway from ${target.managedServiceRoot} to ${target.root} after verification.`,
      );
    }
    if (target.managedServiceRootRedirect) {
      notes.push(formatGatewayServiceRootRedirect(target.managedServiceRootRedirect));
    }
    if (target.explicitTag && !canResolveRegistryVersionForPackageTarget(target.tag)) {
      notes.push("Non-registry package specs skip npm version lookup and downgrade previews.");
    }
    if (hasSchemaRefusal(preflight.packageSchemaPreflight)) {
      notes.push(...formatSchemaRefusalLines(preflight.packageSchemaPreflight, true));
    }
    if (target.updateInstallKind === "git") {
      notes.push(
        "Git preview does not execute target scripts or select a build-tested development fallback. The real update repeats database admission before executing each update.",
      );
    }

    const targetVersionReason = targetVersion
      ? undefined
      : target.updateInstallKind === "git"
        ? gitTarget?.sha && !gitTarget.version
          ? "The selected Git commit has no readable package version."
          : "Git dry-runs do not select a build-tested target version."
        : canResolveRegistryVersionForPackageTarget(target.packageInstallSpec ?? target.tag)
          ? "The package target version could not be resolved."
          : "The package artifact is not staged during a dry-run.";
    const preview = {
      runId: params.runId,
      run,
      dryRun: true,
      root: target.root,
      installKind: prepared.installKind,
      mode,
      updateInstallKind: target.updateInstallKind,
      switchToGit: target.switchToGit,
      switchToPackage: target.switchToPackage,
      restart: prepared.shouldRestart,
      requestedChannel: prepared.requestedChannel,
      storedChannel: target.storedChannel,
      effectiveChannel: target.channel,
      tag: target.packageInstallSpec ?? target.tag,
      currentVersion,
      targetVersion,
      ...(opts.sha && gitTarget?.sha ? { targetSha: gitTarget.sha } : {}),
      ...(targetVersionReason ? { targetVersionReason } : {}),
      downgradeRisk:
        target.updateInstallKind === "git"
          ? implicitCurrent
            ? false
            : gitDowngrade
              ? true
              : gitPinDowngradeRisk(currentVersion, targetVersion)
          : target.downgradeRisk,
      actions,
      notes,
      ...(preflight.preflightFailures?.length ? { failures: preflight.preflightFailures } : {}),
    };
    if (opts.json) {
      defaultRuntime.writeJson(preview);
    } else {
      defaultRuntime.log(theme.heading("Update dry-run"));
      defaultRuntime.log(theme.muted("No changes were applied."));
      defaultRuntime.log("");
      defaultRuntime.log(`  Root: ${theme.muted(preview.root)}`);
      defaultRuntime.log(`  Install kind: ${theme.muted(preview.installKind)}`);
      defaultRuntime.log(`  Mode: ${theme.muted(preview.mode)}`);
      defaultRuntime.log(`  Channel: ${theme.muted(preview.effectiveChannel)}`);
      defaultRuntime.log(`  Tag/spec: ${theme.muted(preview.tag)}`);
      if (preview.targetSha) {
        defaultRuntime.log(`  Target commit: ${theme.muted(preview.targetSha)}`);
      }
      if (target.updateInstallKind === "git" && !preview.currentVersion) {
        defaultRuntime.log("  Current version: unknown");
      } else if (preview.currentVersion) {
        defaultRuntime.log(`  Current version: ${theme.muted(preview.currentVersion)}`);
      }
      if (preview.targetVersion) {
        defaultRuntime.log(`  Target version: ${theme.muted(preview.targetVersion)}`);
      } else if (preview.targetVersionReason) {
        defaultRuntime.log(`  Target version: unresolved (${preview.targetVersionReason})`);
      }
      if (preview.downgradeRisk === null) {
        defaultRuntime.log(
          theme.warn(
            target.updateInstallKind === "git" && !preflight.releaseTag
              ? "  Downgrade risk is unknown because the versions cannot be compared."
              : "  Downgrade risk is unknown. Confirmation is required if the versions cannot be compared.",
          ),
        );
      } else if (preview.downgradeRisk) {
        defaultRuntime.log(
          theme.warn(
            opts.sha
              ? "  The explicitly requested commit is older than the serving release."
              : gitDowngrade
                ? `  ${gitDowngrade.nextAction}`
                : "  Downgrade confirmation would be required in a real run.",
          ),
        );
      }

      const printSection = (heading: string, lines: string[], format = (line: string) => line) => {
        defaultRuntime.log("");
        defaultRuntime.log(theme.heading(heading));
        for (const line of lines) {
          defaultRuntime.log(`  - ${format(line)}`);
        }
      };
      printSection("Planned actions:", preview.actions);
      if (preview.notes.length > 0) {
        printSection("Notes:", preview.notes, theme.muted);
      }
      await printResult(
        {
          runId: params.runId,
          status: "skipped",
          mode,
          reason: "dry-run",
          steps: [],
          durationMs: 0,
        },
        opts,
        {
          record: run,
          ...(!canReadHistory ? { readHistory: false } : {}),
        },
      );
    }
  }
}

/** Record validation, then inspect package admission or Git previews before mutation. */
export async function preflightUpdateCommandSchemas(params: {
  root: string;
  updateInstallKind: "git" | "package" | "unknown";
  switchToGit: boolean;
  shouldRestart: boolean;
  updateStepTimeoutMs: number;
  invocationCwd?: string;
  legacyConfigPlan?: LegacyConfigUpdatePlan;
  callerLegacyConfigPlan?: LegacyConfigUpdatePlan;
  managedServiceRootRedirect: ManagedServiceRootRedirect | null;
  managedServiceRoot?: string;
  channel: UpdateChannel;
  requestedChannel?: UpdateChannel | null;
  devTarget?: DevUpdateTarget;
  packageTargetSchemaVersions?: OpenClawSchemaVersions;
  packageTargetVersion?: string;
  packageInstallSpec?: string | null;
  packageRuntimeTarget?: Parameters<typeof resolvePackageRuntimePreflight>[0]["target"];
  packageAlreadyCurrent?: boolean;
  servingGitSha?: string | null;
  managedServiceNodeRunner?: string;
  expectedForeground?: true;
  candidateAdmissionChecks?: readonly string[];
  malformedConfig?: ConfigFileSnapshot;
  opts: Pick<
    UpdateCommandOptions,
    "dryRun" | "json" | "run" | "runtimeRecoveryEnv" | "tag" | "sha"
  >;
  refuseUpdate: RefuseUpdate;
}): Promise<
  | {
      packageSchemaPreflight: OpenClawDatabaseSchemaPreflight;
      preflightNotes: string[];
      preflightFailures: UpdateDryRunFailure[];
      releaseTag?: string;
      releaseVersion?: string;
      gitTarget?: { version?: string; sha: string };
      gitAlreadyCurrent?: true;
      service?: PreManagedServiceStop;
    }
  | undefined
> {
  const {
    root,
    updateInstallKind,
    switchToGit,
    shouldRestart,
    updateStepTimeoutMs,
    invocationCwd,
    managedServiceRootRedirect,
    channel,
    devTarget,
    packageTargetSchemaVersions,
    opts,
    refuseUpdate,
  } = params;
  const releaseTag =
    opts.dryRun && updateInstallKind === "git" && !switchToGit
      ? (await import("../../update/target.js")).resolveGitReleaseTag(opts)
      : undefined;
  let releaseVersion: string | undefined;
  const run = opts.run;
  const candidateAdmissionChecks =
    updateInstallKind === "package" && !opts.dryRun
      ? (params.candidateAdmissionChecks ?? run?.candidateAdmissionChecks)
      : undefined;
  if (run) {
    recordUpdateRunPhase(run.runId, "validating", undefined, run);
  }
  let packageSchemaPreflight: OpenClawDatabaseSchemaPreflight = {
    incompatible: [],
    indeterminate: [],
  };
  const preflightNotes: string[] = [];
  const preflightFailures: UpdateDryRunFailure[] = [];
  let gitTarget: { version?: string; sha: string } | undefined;
  let gitAlreadyCurrent = false;
  let service: PreManagedServiceStop | undefined;
  if ((opts.dryRun || updateInstallKind === "package") && updateInstallKind !== "unknown") {
    try {
      const { inspectUpdateDatabaseContexts, inspectUpdateManagedServices } =
        await import("./update-command-database-context.js");
      const { inspectGitDryRunTargetSchemaVersions } = await import("./update-command-git.js");
      const inspectionParams: Parameters<typeof inspectUpdateDatabaseContexts>[0] = {
        roots: switchToGit ? [root, resolveGitInstallDir()] : [root],
        updateInstallKind,
        packageAlreadyCurrent: params.packageAlreadyCurrent,
        shouldRestart,
        jsonMode: Boolean(opts.json),
        timeoutMs: updateStepTimeoutMs,
        invocationCwd,
        managedServiceRootRedirect,
        managedServiceRoot: params.managedServiceRoot,
        legacyConfigPlan: params.legacyConfigPlan,
        callerLegacyConfigPlan: params.callerLegacyConfigPlan,
        candidateAdmissionChecks,
        expectedForeground:
          params.expectedForeground || run?.completionOwner === "gateway-restart" || undefined,
      };
      if (params.malformedConfig) {
        await inspectUpdateManagedServices(inspectionParams);
        throw createUpdateConfigFailure(params.malformedConfig);
      }
      const admission = await inspectUpdateDatabaseContexts(inspectionParams);
      service = admission.foreground
        ? undefined
        : (admission.service ?? admission.services.get(root));
      for (const inspectedService of admission.services.values()) {
        if (inspectedService.serviceUpdateVerdict?.kind === "unavailable") {
          preflightNotes.push(inspectedService.serviceUpdateVerdict.message);
        } else if (
          inspectedService.serviceUpdateVerdict?.kind === "owned" &&
          inspectedService.serviceUpdateVerdict.requiresInstallRootRefresh
        ) {
          preflightNotes.push(
            `Gateway service targets ${inspectedService.serviceUpdateVerdict.root}; ${shouldRestart ? "would reconcile it with" : `restart is disabled; run ${formatCliCommand("openclaw doctor --fix", inspectedService.serviceEnv)} to reconcile it with`} the active installation ${root}.`,
          );
        }
      }
      const gitMetadata =
        updateInstallKind === "git"
          ? await inspectGitDryRunTargetSchemaVersions({
              root: switchToGit ? resolveGitInstallDir() : root,
              timeoutMs: updateStepTimeoutMs,
              channel,
              releaseTag,
              devTarget: opts.sha ? { mode: "detached", ref: opts.sha } : devTarget,
            })
          : undefined;
      const target = gitMetadata ?? {
        // A no-op keeps the installed runtime, even if registry metadata describes an older build.
        schemaVersions: params.packageAlreadyCurrent ? undefined : packageTargetSchemaVersions,
      };
      if (releaseTag) {
        releaseVersion = gitMetadata?.version;
      }
      if (gitMetadata?.sha) {
        gitTarget = { version: gitMetadata.version, sha: gitMetadata.sha };
      }
      if ("metadataUnreadable" in target && target.metadataUnreadable) {
        preflightNotes.push(
          "Node compatibility was not checked because the Git target metadata is unavailable.",
        );
        assertReadableGitMetadata(
          target.metadataUnreadable,
          "failureCode" in target && target.failureCode ? target.failureCode : undefined,
        );
      }
      gitAlreadyCurrent = Boolean(
        opts.dryRun &&
        updateInstallKind === "git" &&
        !switchToGit &&
        (opts.sha || releaseTag || channel === "stable" || channel === "beta") &&
        gitTarget &&
        (await gitTargetIsCurrent(
          { checkout: root, sha: gitTarget.sha },
          params.servingGitSha ?? null,
          updateStepTimeoutMs,
        )),
      );
      const installedContexts = candidateAdmissionChecks?.includes("database-schema")
        ? admission.contexts.filter((context) => !isCandidateAdmissionContextCovered(context.env))
        : admission.contexts;
      packageSchemaPreflight = await checkTargetDatabaseSchemasForContexts(
        gitAlreadyCurrent ? undefined : target.schemaVersions,
        installedContexts,
      );
      if (opts.dryRun && updateInstallKind === "git" && !gitAlreadyCurrent) {
        if ("nodeEngine" in target && target.nodeEngine) {
          preflightNotes.push(`Selected Git target requires Node ${target.nodeEngine}.`);
          const runtime = await prepareGitCandidateNodeRuntime(
            root,
            process.env,
            "package-tooling",
            target.nodeEngine,
          );
          if (runtime.step) {
            const message = [runtime.step.stdoutTail, runtime.step.stderrTail]
              .filter(Boolean)
              .join("\n");
            preflightFailures.push({ reason: "preflight-node-runtime-incompatible", message });
            preflightNotes.push(`Would refuse update: ${message}`);
          }
        } else {
          preflightNotes.push(
            "Node compatibility was not checked because the Git target does not declare engines.node.",
          );
        }
      }
      if (opts.dryRun && updateInstallKind === "package") {
        const engineOnly =
          !params.packageAlreadyCurrent &&
          Boolean(params.packageRuntimeTarget?.nodeEngine) &&
          canResolveRegistryVersionForPackageTarget(params.packageInstallSpec ?? "");
        const runtime = await resolvePackageRuntimePreflight({
          ...params,
          engineOnly,
          target: params.packageRuntimeTarget,
          nodeRunner: params.managedServiceNodeRunner,
          timeoutMs: updateStepTimeoutMs,
          alreadyCurrent: params.packageAlreadyCurrent,
          service,
          runtimeRecovery:
            engineOnly && opts.runtimeRecoveryEnv ? { env: opts.runtimeRecoveryEnv } : undefined,
          installedRoot: params.packageAlreadyCurrent ? root : undefined,
        });
        if (!runtime.ok) {
          preflightNotes.push(`Would refuse update: ${runtime.error}`);
          preflightFailures.push({
            reason: engineOnly ? "preflight-node-runtime-incompatible" : "node-runtime-preflight",
            message: runtime.error,
            failureFacts: runtime.failureFacts,
            recoverySteps: runtime.recoverySteps,
          });
        } else if (runtime.value.replacedNodeRunner) {
          preflightNotes.push(
            `Would replace managed gateway service Node (${runtime.value.replacedNodeRunner}) with current Node (${runtime.value.nodeRunner}) for openclaw@${runtime.value.targetVersion}.`,
          );
        }
        if (runtime.ok && runtime.value.nodeSecurityWarning) {
          preflightNotes.push(`SECURITY WARNING: ${runtime.value.nodeSecurityWarning}`);
        }
        if (
          params.packageInstallSpec &&
          !canResolveRegistryVersionForPackageTarget(params.packageInstallSpec)
        ) {
          preflightNotes.push(
            "Configured plugin availability will be checked against the staged package before update checks or activation; this preview does not stage the target.",
          );
        } else {
          const { preflightConfiguredNpmPluginTargets } =
            await import("./update-command-plugin-preflight.js");
          const context = admission.contexts.at(-1)!;
          const pluginWarnings = await preflightConfiguredNpmPluginTargets({
            config: context.configSnapshot.sourceConfig,
            env: context.env,
            targetVersion: params.packageTargetVersion ?? null,
            channel,
            timeoutMs: updateStepTimeoutMs,
          });
          preflightNotes.push(...pluginWarnings.map((warning) => warning.message));
        }
      }
    } catch (error) {
      if (!opts.dryRun) {
        if (error instanceof UpdatePreMutationError) {
          await refuseUpdate(error.reason, error.message, error.failureFacts, error.recoverySteps);
          return undefined;
        }
        throw error;
      }
      if (!(error instanceof UpdatePreMutationError)) {
        throw error;
      }
      if (
        error.reason === "database-schema-preflight" ||
        error.reason === "target-metadata-preflight" ||
        error.reason === "invalid-config" ||
        error.reason === "config-read-failed"
      ) {
        // A best-effort preview reports incomplete admission; it never authorizes mutation.
        preflightNotes.push(error.message.replace(/^Update refused:/u, "Would refuse update:"));
      } else {
        await refuseUpdate(error.reason, error.message, error.failureFacts, error.recoverySteps);
      }
      packageSchemaPreflight = { incompatible: [], indeterminate: [] };
      if (error instanceof UpdatePreMutationError && error.reason === "target-metadata-preflight") {
        preflightFailures.push({
          reason: error.reason,
          message: error.message,
          failureFacts: error.failureFacts,
        });
      }
    }
  }
  if (!opts.dryRun && hasSchemaRefusal(packageSchemaPreflight)) {
    await refuseUpdate(
      "database-schema-preflight",
      formatSchemaRefusalLines(packageSchemaPreflight).join("\n"),
    );
    return undefined;
  }
  return {
    packageSchemaPreflight,
    preflightNotes,
    preflightFailures,
    service,
    releaseTag,
    releaseVersion,
    gitTarget,
    ...(gitAlreadyCurrent ? { gitAlreadyCurrent: true as const } : {}),
  };
}

export async function captureUpdateActivationSchemas(params: {
  root: string;
  env: NodeJS.ProcessEnv;
  config: OpenClawConfig;
  run: UpdateCommandOptions["run"];
  candidateSchemaVersions: OpenClawSchemaVersions | undefined;
  gatewayRestartCompletion: boolean;
  timeoutMs: number;
}) {
  const previousSchemaVersions = parsePackageOpenClawSchemaVersions(
    await tryReadJson<unknown>(path.join(params.root, "package.json")),
  );
  // Post-activation rollback compares against this baseline; without it every
  // failure after activation is reported as unverified state and left installed.
  // PostgreSQL state keeps its candidate-only read until a live-database
  // baseline is proven before the owning Gateway stops.
  const agentPaths = new Set(resolveAgentDirOverrideDatabasePaths(params.env));
  const schemaVersions =
    params.candidateSchemaVersions ||
    !Object.values(resolveDatabaseFamilyEngines(params.config)).includes("postgres")
      ? await readUpdateStateSchemaVersions({
          stateDir: resolveStateDir(params.env),
          config: params.config,
          env: params.env,
          timeoutMs: params.timeoutMs,
          // Doctor leaves retained agent stores unmigrated; the final check excludes them too.
          includeRetainedAgentPaths: true,
          onInventory: (files) => addAgentInventoryPaths(agentPaths, files),
        })
      : undefined;
  const { run, candidateSchemaVersions, gatewayRestartCompletion } = params;
  const pendingMigrations =
    schemaVersions && candidateSchemaVersions
      ? listIncompleteUpdateMigrations(schemaVersions, {
          sharedPath: resolveOpenClawStateSqlitePath(params.env),
          agentPaths,
          candidateSchemaVersions,
        }).filter(({ found }) => found !== null)
      : [];
  if (
    run?.completionOwner === "gateway-restart" &&
    !gatewayRestartCompletion &&
    candidateSchemaVersions
  ) {
    const sharedPath = resolveOpenClawStateSqlitePath(run.env);
    if (
      schemaVersions?.some((entry) => {
        const version = resolveUpdateStateContentVersion(entry);
        return (
          version !== null &&
          version !==
            resolveUpdateStateTargetVersion(entry.path, {
              sharedPath,
              candidateSchemaVersions,
            })
        );
      })
    ) {
      throw new UpdatePreMutationError(
        "target-native-unsupported",
        "Target runtime cannot preserve the foreground Gateway's completion owner after state migration; refusing activation.",
      );
    }
  }
  return { previousSchemaVersions, schemaVersions, pendingMigrations };
}

/** Doctor migrates under exclusive maintenance, which a Gateway this update did not stop keeps. */
export async function assertPendingMigrationsAdmitted(params: {
  pendingMigrations: ReadonlyArray<{ path: string; expected: number; found: number | null }>;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<void> {
  // Unreadable ownership leaves the decision to Doctor's own admission.
  const owner = params.pendingMigrations.length
    ? await readActiveGatewayLockIdentity({ env: params.env, timeoutMs: params.timeoutMs }).catch(
        () => undefined,
      )
    : undefined;
  if (!owner) {
    return;
  }
  const stores = params.pendingMigrations
    .map(({ path: file, expected, found }) => `${file} (schema ${found} -> ${expected})`)
    .join(", ");
  throw new UpdatePreMutationError(
    "database-migration-owner-live",
    `A Gateway (PID ${owner.pid}) owns the state and this update does not stop it. Stop it via its service manager or Ctrl+C, then rerun ${formatCliCommand("openclaw update", params.env)}. Database: ${stores}`,
  );
}

/**
 * Update Doctor takes native exclusion of the shared state on every activation, and
 * updates stop Gateways, not node services. A running node host keeps that state open.
 */
export async function assertNodeServiceReleasesUpdateState(params: {
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<void> {
  const service = resolveNodeService();
  const options = { timeoutMs: params.timeoutMs };
  // Unreadable service state leaves the decision to Doctor's own admission.
  const [command, runtime] = await Promise.all([
    service.readCommand(params.env, options).catch(() => null),
    service.readRuntime(params.env, options).catch(() => undefined),
  ]);
  // The service resolves its state without this CLI's selectors; aliases name one directory.
  const serviceEnv = mergeGatewayServiceEnv(params.env, command);
  if (
    !command ||
    runtime?.status !== "running" ||
    serviceEnv.OPENCLAW_SERVICE_KIND !== NODE_SERVICE_KIND ||
    resolveUpdateSqlitePath(resolveStateDir(serviceEnv)) !==
      resolveUpdateSqlitePath(resolveStateDir(params.env))
  ) {
    return;
  }
  const pid = runtime.pid ? ` (PID ${runtime.pid})` : "";
  throw new UpdatePreMutationError(
    "database-migration-owner-live",
    `Node host${pid} keeps the state open and does not stop for updates. Run ${formatCliCommand("openclaw node stop", params.env)}, ${formatCliCommand("openclaw update", params.env)}, then ${formatCliCommand("openclaw node start", params.env)}. Database: ${resolveOpenClawStateSqlitePath(params.env)}`,
  );
}
