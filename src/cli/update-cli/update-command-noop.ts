import type { LegacyConfigUpdatePlan } from "../../commands/doctor/legacy-config-repair.js";
import { withConfigWriteLock } from "../../config/write-lock.js";
import { normalizeUpdateChannel } from "../../infra/update-channels.js";
import { withPluginLifecycleLease } from "../../plugins/plugin-lifecycle-lease.js";
import { defaultRuntime } from "../../runtime.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { assertOpenClawStateWriteAllowedAtPath } from "../../state/openclaw-state-ownership-preflight.js";
import {
  admitNodeOnlyTrialRetirement,
  retireNodeOnlyPendingTrial,
} from "../../update/installation-identity.js";
import { readPackageVersion, UpdatePreMutationError } from "./shared.js";
import {
  maybeRepairLegacyConfigForUpdateChannel,
  readUpdateChannelConfig,
} from "./update-command-config.js";
import { inspectUpdateDatabaseContexts } from "./update-command-database-context.js";
import { createUpdateCommandExecutionGuards } from "./update-command-execution-guards.js";
import type { FinishUpdateParams } from "./update-command-finish-types.js";
import { captureOwnedManagedUpdateContext } from "./update-command-managed-context.js";
import { createPackageRuntimeRecovery } from "./update-command-node-runtime.js";
import { preflightConfiguredNpmPluginTargets } from "./update-command-plugin-preflight.js";
import { finishUpdate } from "./update-command-post-update.js";
import type { RefuseUpdate } from "./update-command-result.js";
import { resolvePackageRuntimePreflight } from "./update-command-runtime-preflight.js";
import type { ManagedServiceRootRedirect } from "./update-command-service-context-types.js";
import { withOwnedManagedUpdateEnv } from "./update-command-service-env.js";
import { GatewayServiceUpdateOwnershipError } from "./update-command-service-plan.js";
import {
  maybeStopManagedServiceBeforeMutableUpdate,
  mutableUpdateGatewayServiceBlock,
} from "./update-command-service.js";

export async function finishAlreadyCurrentUpdate(
  params: Pick<
    FinishUpdateParams,
    | "opts"
    | "result"
    | "root"
    | "previousInstallRoot"
    | "requestedChannel"
    | "storedChannel"
    | "channel"
    | "shouldRestart"
    | "updateStepTimeoutMs"
    | "invocationCwd"
    | "startedAt"
    | "controlPlaneUpdateSentinelMeta"
    | "packageUpdateNodeRunner"
    | "ownedManagedUpdateEnv"
  > & {
    managedServiceRootRedirect: ManagedServiceRootRedirect | null;
    managedServiceRoot?: string;
    legacyConfigPlan?: LegacyConfigUpdatePlan;
    callerLegacyConfigPlan?: LegacyConfigUpdatePlan;
    runtimeTarget?: Parameters<typeof resolvePackageRuntimePreflight>[0]["target"];
    stop: () => void;
    refuseUpdate: RefuseUpdate;
  },
): Promise<void> {
  const { assertCurrent } = createUpdateCommandExecutionGuards(params.opts, params.root);
  await withOwnedManagedUpdateEnv(params.ownedManagedUpdateEnv, async () => {
    const result = {
      ...params.result,
      after: {
        ...(params.result.after ?? params.result.before),
        version:
          params.result.after?.version ??
          params.result.before?.version ??
          (await readPackageVersion(params.root)),
      },
    };
    const completion = () => ({
      ...params,
      result,
      coreAlreadyCurrent: true,
      mutationStarted: false,
      installKindChanged: false,
      downgradeRisk: false,
    });
    const inspection = {
      ...params,
      roots: [params.root],
      packageAlreadyCurrent: true,
      updateInstallKind: params.result.mode === "git" ? ("git" as const) : ("package" as const),
      jsonMode: Boolean(params.opts.json),
      timeoutMs: params.updateStepTimeoutMs,
      expectedForeground: params.opts.run?.completionOwner === "gateway-restart" || undefined,
      candidateAdmissionChecks:
        params.result.mode === "git" ? undefined : params.opts.run?.candidateAdmissionChecks,
    };
    const admission = await inspectUpdateDatabaseContexts(inspection);
    const service = admission.service;
    const context = admission.foreground ? admission.contexts[0]! : admission.contexts.at(-1)!;
    const membership = await mutableUpdateGatewayServiceBlock({
      preManagedServiceStop:
        service ?? admission.services.get(params.managedServiceRoot ?? params.root),
      root: params.root,
      runId: params.opts.run?.runId,
    });
    if (membership) {
      const deferredMaintenance =
        "Core is already current; plugin, runtime, and service maintenance was deferred. " +
        (params.requestedChannel && params.requestedChannel !== params.storedChannel
          ? `Requested channel change to ${params.requestedChannel} was not applied; retry with --channel ${params.requestedChannel}. `
          : "") +
        membership.message;
      result.steps.push({
        name: "current-core-maintenance",
        command: "openclaw update",
        cwd: params.root,
        durationMs: 0,
        exitCode: 0,
        advisory: { kind: "recoverable-maintenance", message: deferredMaintenance },
      });
      params.stop();
      await finishUpdate({
        ...completion(),
        deferredMaintenance,
        preManagedServiceStop: service,
        ownedManagedUpdateEnv: context.env,
        configSnapshot: context.configSnapshot,
        preUpdatePluginInstallRecords: {},
      });
      return;
    }
    const canRefreshRuntime =
      params.shouldRestart &&
      service?.serviceUpdateVerdict?.kind === "owned" &&
      service.serviceUpdateVerdict.refreshDefinition;
    const runtime = await resolvePackageRuntimePreflight({
      ...params,
      target: params.runtimeTarget,
      installedRoot: params.root,
      nodeRunner: params.packageUpdateNodeRunner,
      alreadyCurrent: true,
      service: admission.foreground ? undefined : (service ?? admission.services.get(params.root)),
      sourceRoot: result.mode === "git" ? params.root : undefined,
      timeoutMs: params.updateStepTimeoutMs,
      runtimeRecovery:
        !service?.serviceNodeRunner || canRefreshRuntime
          ? createPackageRuntimeRecovery({
              root: params.root,
              opts: params.opts,
              timeoutMs: params.updateStepTimeoutMs,
            })
          : undefined,
    });
    if (!runtime.ok) {
      throw new UpdatePreMutationError("node-runtime-preflight", runtime.error, {
        failureFacts: runtime.failureFacts,
        recoverySteps: runtime.recoverySteps,
      });
    }
    const packageUpdateNodeRunner = runtime.value.nodeRunner;
    const pluginWarnings = await preflightConfiguredNpmPluginTargets({
      config: context.configSnapshot.sourceConfig,
      env: context.env,
      targetVersion: result.after.version,
      channel: params.channel,
      timeoutMs: params.updateStepTimeoutMs,
    });
    for (const warning of pluginWarnings) {
      defaultRuntime[params.opts.json ? "error" : "log"](warning.message);
    }
    const nodeOnlyTrial =
      result.mode === "git"
        ? undefined
        : admitNodeOnlyTrialRetirement(params.opts.run?.nodeOnlyTrial, context.env);
    let stopState = admission.foreground
      ? undefined
      : admission.services.get(params.managedServiceRoot ?? params.root);
    if (
      process.platform === "linux" &&
      stopState?.serviceUpdateVerdict?.kind === "owned" &&
      !stopState.blockMessage
    ) {
      stopState = await maybeStopManagedServiceBeforeMutableUpdate({
        ...inspection,
        root: params.managedServiceRoot ?? params.root,
        handoffRoot: params.managedServiceRoot ? params.root : undefined,
        phase: "refresh",
        expectedService: stopState,
        updateRun: params.opts.run,
      });
    }
    await assertOpenClawStateWriteAllowedAtPath({
      databasePath: resolveOpenClawStateSqlitePath(context.env),
      env: context.env,
    });
    const owned = await captureOwnedManagedUpdateContext({
      stopState,
      invocationCwd: params.invocationCwd,
    });
    const env = owned?.env ?? context.env;
    let configSnapshot = owned?.configSnapshot ?? context.configSnapshot;
    let plan =
      context.legacyConfigPlan?.snapshot.path === configSnapshot.path
        ? context.legacyConfigPlan
        : undefined;
    if (!configSnapshot.valid && !plan && context.configValidation === "candidate") {
      ({ configSnapshot, legacyConfigPlan: plan } = await withOwnedManagedUpdateEnv(env, () =>
        readUpdateChannelConfig(true),
      ));
    }
    const storedChannel = normalizeUpdateChannel(
      (plan?.config ?? configSnapshot.config).update?.channel,
    );
    const beforeRepair = configSnapshot;
    if (plan) {
      const repairStartedAt = Date.now();
      await params.opts.run?.captureOriginal?.();
      assertCurrent();
      configSnapshot = await withOwnedManagedUpdateEnv(env, () =>
        withPluginLifecycleLease({ assertCurrent }, () =>
          withConfigWriteLock(
            configSnapshot.path,
            () =>
              maybeRepairLegacyConfigForUpdateChannel({
                configSnapshot,
                plan,
                jsonMode: Boolean(params.opts.json),
              }),
            env,
            assertCurrent,
          ),
        ),
      );
      if (configSnapshot.valid && beforeRepair.raw !== configSnapshot.raw && plan.changes.length) {
        result.steps.push({
          name: "config migration",
          command: "openclaw doctor",
          cwd: params.root,
          durationMs: Date.now() - repairStartedAt,
          exitCode: 0,
          configChanges: plan.changes.map((message) => ({ kind: "migration", message })),
        });
      }
    }
    if (!configSnapshot.valid) {
      throw new Error("Update refused: the selected configuration is still invalid.");
    }
    result.status =
      beforeRepair.raw !== configSnapshot.raw || plan?.changes.length ? "ok" : "skipped";
    if (result.status === "ok") {
      delete result.reason;
    } else {
      result.reason = "already-current";
    }
    params.stop();
    const finished = await finishUpdate({
      ...completion(),
      packageUpdateNodeRunner,
      serviceRuntimeRefreshRequired: Boolean(
        params.managedServiceRoot || runtime.value.replacedNodeRunner,
      ),
      storedChannel,
      preManagedServiceStop: stopState,
      ownedManagedUpdateEnv: env,
      configSnapshot,
      preUpdatePluginInstallRecords: owned?.pluginInstallRecords ?? {},
    });
    if (nodeOnlyTrial && finished.status !== "error") {
      await retireNodeOnlyPendingTrial(nodeOnlyTrial, env);
    }
  }).catch(async (error: unknown) => {
    if (
      error instanceof UpdatePreMutationError ||
      error instanceof GatewayServiceUpdateOwnershipError
    ) {
      await params.refuseUpdate(
        error instanceof UpdatePreMutationError ? error.reason : "managed-service-preflight",
        error.message,
        error.failureFacts,
        error instanceof UpdatePreMutationError ? error.recoverySteps : undefined,
      );
      return;
    }
    throw error;
  });
}
