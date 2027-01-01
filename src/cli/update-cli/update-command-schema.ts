import path from "node:path";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import type { LegacyConfigUpdatePlan } from "../../commands/doctor/legacy-config-repair.js";
import { isNamedProfile, resolveStateDir } from "../../config/paths.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../../config/types.openclaw.js";
import { NODE_SERVICE_KIND } from "../../daemon/constants.js";
import { resolveNodeService } from "../../daemon/node-service.js";
import { mergeGatewayServiceEnv } from "../../daemon/service-env-merge.js";
import {
  getScopedDatabaseEngineSelection,
  withDatabaseEngineSelection,
} from "../../infra/database-engine/context.js";
import { resolveDatabaseFamilyEngines } from "../../infra/database-engine/registry.js";
import type { DatabaseEngineSelection } from "../../infra/database-engine/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { isRegularFile } from "../../infra/executable-path.js";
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
import { defaultRuntime } from "../../runtime.js";
import type { UpdateRecoveryStep } from "../../shared/update-outcome.js";
import { UPDATE_GLOBAL_PERMISSION_REASON } from "../../shared/update-outcome.js";
import {
  preflightOpenClawDatabaseSchemas,
  type OpenClawDatabaseSchemaPreflight,
} from "../../state/openclaw-database-preflight.js";
import { dropReadableDatabases } from "../../state/openclaw-database-preflight.messages.js";
import {
  parseOpenClawSchemaVersions,
  parsePackageOpenClawSchemaVersions,
  type OpenClawSchemaVersions,
} from "../../state/openclaw-schema-versions.js";
import { NEWER_DATABASE_SCHEMA_DOCS_URL } from "../../state/openclaw-state-db-contract.js";
import { isArtifactPreservingStateRead } from "../../state/openclaw-state-db-readonly.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import {
  gitPinDowngradeRisk,
  readGitPinInstallation,
  resolveInstalledPackageFrontend,
} from "../../update/installation-identity.js";
import { isManagedReleaseLauncher } from "../../update/launcher.js";
import { checkGatewayReleasePin } from "../../update/preflight.js";
import { assertNoLiveSlotSibling } from "../../update/serving-release.js";
import { hasReleaseUpdateOwner, resolvePrefix } from "../../update/store.js";
import { VERSION } from "../../version.js";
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
import { withOwnedManagedUpdateEnv } from "./update-command-service-env.js";
import type { resolveUpdateCommandTarget } from "./update-command-target.js";

type PreviewReaderContext = {
  managedEnv?: NodeJS.ProcessEnv;
  selection: DatabaseEngineSelection;
};

type UpdateDryRunFailure = {
  recoverySteps?: readonly UpdateRecoveryStep[];
  reason: string;
  message: string;
  failureFacts?: readonly UpdateFailureFact[];
};

function previewPackageRestart(service?: PreManagedServiceStop): string {
  if (service?.serviceUpdateVerdict?.kind === "absent") {
    return "Run Doctor checks; skip the local Gateway restart (no service or listener)";
  }
  if (
    service?.serviceUpdateVerdict?.kind === "owned" &&
    service.running &&
    service.serviceMutationAllowed !== false
  ) {
    return "Restart gateway service and run doctor checks";
  }
  return "Run Doctor checks; restart the local Gateway only if this installation can manage it";
}

async function previewDelegatedReader(
  root: string,
  env: NodeJS.ProcessEnv,
  callerFrontend?: Awaited<ReturnType<typeof resolveInstalledPackageFrontend>> | null,
) {
  const launcher = path.join(resolvePrefix(env), "openclaw-launcher.mjs");
  if (!(await isManagedReleaseLauncher(launcher, env))) {
    return undefined;
  }
  const frontend =
    callerFrontend === undefined ? await resolveInstalledPackageFrontend(root) : callerFrontend;
  if (!frontend || !isRegularFile(path.join(frontend.active.releaseRoot, "dist", "entry.js"))) {
    return undefined;
  }
  const manifest = await tryReadJson<{
    name?: unknown;
    version?: unknown;
    openclaw?: { schemaVersions?: unknown; recoverableStateSchema?: unknown };
  }>(path.join(frontend.active.releaseRoot, "package.json"), { maxBytes: 1024 * 1024 });
  const supportedVersions = parseOpenClawSchemaVersions(manifest?.openclaw?.schemaVersions);
  if (
    manifest?.name !== DEFAULT_PACKAGE_NAME ||
    manifest.version !== frontend.selectedVersion ||
    !supportedVersions
  ) {
    return undefined;
  }
  const schemas = await preflightOpenClawDatabaseSchemas({
    env,
    scope: "state",
    preserveSourceArtifacts: true,
    supportedVersions,
  });
  dropReadableDatabases(schemas);
  const mismatch = schemas.incompatible[0];
  const withdrawn = schemas.withdrawnStateSchema;
  const needsRecovery =
    withdrawn !== undefined &&
    supportedVersions.state < withdrawn &&
    manifest.openclaw?.recoverableStateSchema !== withdrawn;
  if (!mismatch && !needsRecovery) {
    return undefined;
  }
  const requirement = mismatch
    ? `requires ${mismatch.readerFloor ?? mismatch.foundVersion}${needsRecovery ? ` with recovery from withdrawn schema ${withdrawn}` : ""}`
    : `needs recovery from withdrawn schema ${withdrawn}. This updater does not advertise that capability`;
  return {
    reason: "database-schema-preflight",
    message: `The resident updater ${frontend.selectedVersion} supports state schema ${supportedVersions.state}, but this database ${requirement}. The launcher selects this updater before the requested update can run. Leave the Gateway running. See ${NEWER_DATABASE_SCHEMA_DOCS_URL}.`,
  };
}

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
  > & { preparesRelease?: boolean };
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
      preparesRelease: prepared.preparesRelease,
      expectedForeground:
        prepared.controlPlaneUpdateSentinelMeta?.completionOwner === "gateway-restart" || undefined,
    }));
  if (preflight) {
    preflight.preflightNotes.push(...(prepared.packageActivationNotes ?? []));
    const securityNote = `SECURITY WARNING: ${prepared.nodeSecurityWarning}`;
    if (prepared.nodeSecurityWarning && !preflight.preflightNotes.includes(securityNote)) {
      preflight.preflightNotes.push(securityNote);
    }
    if (target.inspectionWarning) {
      preflight.preflightNotes.push(target.inspectionWarning);
    }
    const reportRefusal = (failure: UpdateDryRunFailure) => {
      preflight.preflightFailures.push(failure);
      preflight.preflightNotes.push(`Would refuse update: ${failure.message}`);
    };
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
        reportRefusal({
          reason:
            admission.name === "package-permissions"
              ? UPDATE_GLOBAL_PERMISSION_REASON
              : admission.name,
          message: admission.stderrTail,
          failureFacts: admission.failureFacts,
        });
      }
    }
    const env = opts.run?.env ?? process.env;
    const owned = await hasReleaseUpdateOwner(env);
    const gitRelease = prepared.installKind === "git" && target.updateInstallKind === "git";
    const pin =
      (target.previewFrontend && !target.packageAlreadyCurrent) || gitRelease
        ? await checkGatewayReleasePin(resolvePrefix(env), env)
        : undefined;
    if (pin) {
      reportRefusal(pin);
    } else if (!target.packageAlreadyCurrent && owned) {
      await assertNoLiveSlotSibling(path.join(resolvePrefix(env), "openclaw"), env).catch(
        (error: unknown) => {
          if (!(error instanceof UpdatePreMutationError)) {
            throw error;
          }
          const { reason, message, failureFacts } = error;
          reportRefusal({ reason, message, failureFacts });
        },
      );
    }
    if (
      preflight.readerContext &&
      prepared.preparesRelease &&
      prepared.installKind === "package" &&
      target.updateInstallKind === "package"
    ) {
      const { managedEnv, selection } = preflight.readerContext;
      const refusal = await withOwnedManagedUpdateEnv(managedEnv, () =>
        withDatabaseEngineSelection(selection, () =>
          previewDelegatedReader(
            prepared.discoveredRoot,
            managedEnv ?? env,
            managedEnv ? undefined : target.callerFrontend,
          ),
        ),
      );
      if (refusal) {
        reportRefusal(refusal);
      }
    }
    const mode = target.mode;

    const currentRelease = target.previewFrontend && target.packageAlreadyCurrent;
    // The first update of a package install also prepares a managed release (tryRunReleaseUpdateCommand).
    const releaseConversion =
      !owned &&
      (prepared.installKind === "package" || target.updateInstallKind === "package") &&
      !target.packageAlreadyCurrent &&
      prepared.preparesRelease;
    const firstRelease =
      releaseConversion &&
      prepared.installKind === "package" &&
      target.updateInstallKind === "package";
    const verdict = preflight.service?.serviceUpdateVerdict;
    if (
      releaseConversion &&
      verdict?.kind === "owned" &&
      verdict.root === target.root &&
      verdict.definitionRefusal
    ) {
      reportRefusal({ reason: "service-definition", message: verdict.definitionRefusal });
    }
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
    } else if (gitRelease) {
      const location = owned ? "beside the serving release" : "under the state directory";
      actions.push(
        preflight.gitPin
          ? `Select Git ${opts.sha ? "commit" : "release"} ${preflight.gitPin} and prepare a separate release ${location} (leaving the source checkout unchanged)`
          : `Prepare Git release on channel ${target.channel} ${location} (leaving the source checkout unchanged)`,
      );
      if (!owned) {
        actions.push(
          "Make the openclaw command and Gateway forward to the managed release launcher",
        );
      }
    } else if (params.malformedConfig && target.updateInstallKind === "package") {
      actions.push("Determine the package update plan after repairing the configuration");
    } else if (currentRelease) {
      actions.push(
        `Core ${target.currentVersion} is already current; check for plugin updates on the serving release`,
      );
    } else if (target.previewFrontend || firstRelease) {
      actions.push(
        `Prepare package release ${target.packageInstallSpec ?? target.tag} ${firstRelease ? "under the state directory" : "beside the serving release"}`,
      );
      if (firstRelease) {
        actions.push(
          process.platform === "linux" && isNamedProfile(env)
            ? "Leave the global openclaw command unchanged if this profile’s service uses its own launcher"
            : "Make the global openclaw command forward to the managed release launcher",
        );
      }
    } else if (target.packageAlreadyCurrent) {
      actions.push(
        `Refresh package install with spec ${target.packageInstallSpec ?? target.tag}; current version already matches ${target.targetVersion}`,
      );
    } else {
      actions.push(
        `Run global package manager update with spec ${target.packageInstallSpec ?? target.tag}`,
      );
    }
    if (!currentRelease) {
      actions.push(
        "Run plugin update sync after core update",
        "Refresh shell completion cache (if needed)",
      );
    }
    const restartAction = currentRelease
      ? "Restart the running Gateway only if plugins change"
      : target.previewFrontend || firstRelease || gitRelease
        ? "Restart the Gateway to activate the prepared release (without a Gateway service, at its next start)"
        : previewPackageRestart(preflight.service);
    actions.push(
      prepared.shouldRestart ? restartAction : "Skip restart (because --no-restart is set)",
    );

    const notes: string[] = [...(preflight.preflightNotes ?? [])];
    if (opts.tag && target.updateInstallKind === "git" && !preflight.gitPin) {
      notes.push("Git updates use --tag only with an exact release version.");
    }
    if (target.fallbackToLatest) {
      notes.push("Beta channel resolves to latest for this run (fallback).");
    }
    if (target.managedServiceRoot) {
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
        "Git preview does not execute target scripts or select a build-tested development fallback. The real update repeats database admission before executing each update. When the serving build already matches the target, it normally prepares no release, updates plugins and restarts the Gateway only if plugins change.",
      );
    }

    const canReadHistory = !params.malformedConfig && Boolean(getScopedDatabaseEngineSelection());
    const run = canReadHistory ? getUpdateRun(params.runId, { env: opts.run?.env }) : undefined;
    const serving = preflight.gitPin
      ? await readGitPinInstallation(target.root, opts.run?.env)
      : null;
    const currentVersion = preflight.gitPin
      ? serving
        ? serving.version
        : VERSION
      : (run?.before?.version ?? target.currentVersion);
    const targetVersion = preflight.gitPin
      ? (preflight.releaseVersion ?? null)
      : target.targetVersion;
    const targetVersionReason = targetVersion
      ? undefined
      : target.updateInstallKind === "git"
        ? "Git dry-runs do not select a build-tested target version."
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
      ...(targetVersionReason ? { targetVersionReason } : {}),
      downgradeRisk: preflight.gitPin
        ? gitPinDowngradeRisk(currentVersion, preflight.releaseVersion)
        : target.downgradeRisk,
      actions: pin ? [] : actions,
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
      if (preflight.gitPin && !preview.currentVersion) {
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
            "  Downgrade risk is unknown. Confirmation is required if the versions cannot be compared.",
          ),
        );
      } else if (preview.downgradeRisk) {
        defaultRuntime.log(theme.warn("  Downgrade confirmation would be required in a real run."));
      }

      const printSection = (heading: string, lines: string[], format = (line: string) => line) => {
        if (lines.length === 0) {
          return;
        }
        defaultRuntime.log("");
        defaultRuntime.log(theme.heading(heading));
        for (const line of lines) {
          defaultRuntime.log(`  - ${format(line)}`);
        }
      };
      printSection("Planned actions:", preview.actions);
      printSection("Notes:", preview.notes, theme.muted);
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
          printedWarning: prepared.nodeSecurityWarning,
          ...(!canReadHistory ? { readHistory: false } : {}),
        },
      );
    }
  }
}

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
  preparesRelease?: boolean;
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
      gitPin?: string;
      releaseVersion?: string;
      service?: PreManagedServiceStop;
      readerContext?: PreviewReaderContext;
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
  let releaseTag: string | undefined;
  let sha: string | undefined;
  let gitPin: string | undefined;
  if (opts.dryRun && updateInstallKind === "git" && !switchToGit) {
    const { localGitCommit, resolveGitReleaseTag } = await import("../../update/target.js");
    releaseTag = resolveGitReleaseTag(opts);
    sha = opts.sha;
    gitPin = releaseTag ?? localGitCommit({ sha });
  }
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
  let service: PreManagedServiceStop | undefined;
  let readerContext: PreviewReaderContext | undefined;
  if ((opts.dryRun || updateInstallKind === "package") && updateInstallKind !== "unknown") {
    try {
      const { inspectUpdateDatabaseContexts, inspectUpdateManagedServices } =
        await import("./update-command-database-context.js");
      const { inspectGitDryRunTargetSchemaVersions } = await import("./update-command-git.js");
      const inspectionParams: Parameters<typeof inspectUpdateDatabaseContexts>[0] = {
        roots: switchToGit ? [root, resolveGitInstallDir()] : [root],
        updateInstallKind,
        packageAlreadyCurrent: params.packageAlreadyCurrent,
        preparesRelease: params.preparesRelease,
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
      const installedContexts = candidateAdmissionChecks?.includes("database-schema")
        ? admission.contexts.filter((context) => !isCandidateAdmissionContextCovered(context.env))
        : admission.contexts;
      if (opts.dryRun) {
        const [{ discoverDatabases }, { resolveDatabaseEngineSelection }] = await Promise.all([
          import("../../state/state-upgrade-databases.js"),
          import("../../infra/database-engine/config.js"),
        ]);
        const readerEnv = admission.managedEnv ?? admission.contexts[0]?.env;
        for (const context of installedContexts) {
          await resolveDatabaseEngineSelection(context.config, context.env)
            .then((selection) => {
              if (context.env === readerEnv) {
                readerContext = { managedEnv: admission.managedEnv, selection };
              }
              return withDatabaseEngineSelection(selection, () =>
                discoverDatabases(resolveStateDir(context.env), context.config, context.env),
              );
            })
            .catch((error: unknown) =>
              preflightNotes.push(`Would refuse update: ${formatErrorMessage(error)}`),
            );
        }
      }
      const target =
        updateInstallKind === "git"
          ? await inspectGitDryRunTargetSchemaVersions({
              root: switchToGit ? resolveGitInstallDir() : root,
              timeoutMs: updateStepTimeoutMs,
              channel: sha ? "dev" : channel,
              devTarget: sha ? { mode: "detached", ref: sha } : devTarget,
              releaseTag,
            })
          : {
              schemaVersions: params.packageAlreadyCurrent
                ? undefined
                : packageTargetSchemaVersions,
            };
      if (gitPin && "version" in target) {
        releaseVersion = target.version;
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
      packageSchemaPreflight = await checkTargetDatabaseSchemasForContexts(
        target.schemaVersions,
        installedContexts,
      );
      if (opts.dryRun && updateInstallKind === "git") {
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
        preflightNotes.push(error.message.replace(/^Update refused:/u, "Would refuse update:"));
        preflightFailures.push({
          reason: error.reason,
          message: error.message,
          failureFacts: error.failureFacts,
          ...(error.recoverySteps ? { recoverySteps: error.recoverySteps } : {}),
        });
      } else {
        await refuseUpdate(error.reason, error.message, error.failureFacts, error.recoverySteps);
      }
      packageSchemaPreflight = { incompatible: [], indeterminate: [] };
    }
  }
  if (hasSchemaRefusal(packageSchemaPreflight)) {
    const message = formatSchemaRefusalLines(packageSchemaPreflight, opts.dryRun).join("\n");
    if (!opts.dryRun) {
      await refuseUpdate("database-schema-preflight", message);
      return undefined;
    }
    preflightFailures.push({ reason: "database-schema-preflight", message });
  }
  return {
    packageSchemaPreflight,
    preflightNotes,
    preflightFailures,
    service,
    readerContext,
    gitPin,
    releaseVersion,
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
  const agentPaths = new Set(resolveAgentDirOverrideDatabasePaths(params.env));
  const schemaVersions =
    params.candidateSchemaVersions ||
    !Object.values(resolveDatabaseFamilyEngines(params.config)).includes("postgres")
      ? await readUpdateStateSchemaVersions({
          stateDir: resolveStateDir(params.env),
          config: params.config,
          env: params.env,
          timeoutMs: params.timeoutMs,
          includeRetainedAgentPaths: true,
          preserveSourceArtifacts: isArtifactPreservingStateRead(),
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

export async function assertPendingMigrationsAdmitted(params: {
  pendingMigrations: ReadonlyArray<{ path: string; expected: number; found: number | null }>;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<void> {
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
    `A Gateway (PID ${owner.pid}) owns the state. Stop it with Ctrl+C or its service manager. Rerun your original update command. Then restart the Gateway. Database: ${stores}`,
  );
}

export async function assertNodeServiceReleasesUpdateState(params: {
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<void> {
  const service = resolveNodeService();
  const options = { timeoutMs: params.timeoutMs };
  const [command, runtime] = await Promise.all([
    service.readCommand(params.env, options).catch(() => null),
    service.readRuntime(params.env, options).catch(() => undefined),
  ]);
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
