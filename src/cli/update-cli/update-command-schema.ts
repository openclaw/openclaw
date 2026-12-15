import path from "node:path";
import type { LegacyConfigUpdatePlan } from "../../commands/doctor/legacy-config-repair.js";
import { resolveStateDir } from "../../config/paths.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../../config/types.openclaw.js";
import { NODE_SERVICE_KIND } from "../../daemon/constants.js";
import { resolveNodeService } from "../../daemon/node-service.js";
import { mergeGatewayServiceEnv } from "../../daemon/service-env-merge.js";
import { resolveDatabaseFamilyEngines } from "../../infra/database-engine/registry.js";
import { readActiveGatewayLockIdentity } from "../../infra/gateway-lock.js";
import { tryReadJson } from "../../infra/json-files.js";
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
import { recordUpdateRunPhase } from "../../infra/update-run-ledger.js";
import { prepareGitCandidateNodeRuntime } from "../../infra/update-runner-git-node-preflight.js";
import type { UpdateRecoveryStep } from "../../shared/update-outcome.js";
import type { OpenClawDatabaseSchemaPreflight } from "../../state/openclaw-database-preflight.js";
import {
  parsePackageOpenClawSchemaVersions,
  type OpenClawSchemaVersions,
} from "../../state/openclaw-schema-versions.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { formatCliCommand } from "../command-format.js";
import {
  assertReadableGitMetadata,
  checkTargetDatabaseSchemasForContexts,
  formatSchemaRefusalLines,
  hasSchemaRefusal,
  isCandidateAdmissionContextCovered,
} from "./schema-preflight.js";
import {
  resolveGitInstallDir,
  UpdatePreMutationError,
  type UpdateCommandOptions,
} from "./shared.js";
import { createUpdateConfigFailure } from "./update-command-config-failure.js";
import type { RefuseUpdate } from "./update-command-result.js";
import { resolvePackageRuntimePreflight } from "./update-command-runtime-preflight.js";
import type {
  ManagedServiceRootRedirect,
  PreManagedServiceStop,
} from "./update-command-service-context-types.js";

type UpdateDryRunFailure = {
  recoverySteps?: readonly UpdateRecoveryStep[];
  reason: string;
  message: string;
  failureFacts?: readonly UpdateFailureFact[];
};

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
  if (opts.dryRun && updateInstallKind === "git" && !switchToGit) {
    const { localGitCommit, resolveGitReleaseTag } = await import("../../update/target.js");
    releaseTag = resolveGitReleaseTag(opts);
    sha = localGitCommit({
      restart: shouldRestart,
      channel: params.requestedChannel,
      sha: opts.sha,
    });
  }
  const gitPin = releaseTag ?? sha;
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
      const installedContexts = candidateAdmissionChecks?.includes("database-schema")
        ? admission.contexts.filter((context) => !isCandidateAdmissionContextCovered(context.env))
        : admission.contexts;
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
    `A Gateway (PID ${owner.pid}) owns the state and this update does not stop it. Stop it via its service manager or Ctrl+C, then rerun ${formatCliCommand("openclaw update", params.env)}. Database: ${stores}`,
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
