import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import type { DoctorMaintenanceParams } from "../../commands/doctor-maintenance-types.js";
import { readConfigFileSnapshot } from "../../config/config.js";
import type { PluginInstallRecord } from "../../config/types.plugins.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { resolveOpenClawPackageRootSync } from "../../infra/openclaw-root.js";
import { normalizeUpdateChannel, type UpdateChannel } from "../../infra/update-channels.js";
import {
  UPDATE_RUN_ID_ENV,
  readControlPlaneUpdateSentinelMeta,
} from "../../infra/update-control-plane-sentinel.js";
import { DoctorMaintenanceRefusalError } from "../../infra/update-doctor-result.js";
import {
  resolveUpdateInstallRoot,
  updateInstallRootsMatch,
} from "../../infra/update-install-root.js";
import { createManagedHandoffProcessIdentityReader } from "../../infra/update-managed-service-handoff-process.js";
import type { HandoffProcessIdentity } from "../../infra/update-managed-service-handoff-schema.js";
import { readRetiredPluginVersionDriftWarnings } from "../../infra/update-plugin-version-warnings.js";
import {
  POST_CORE_UPDATE_REQUESTED_CHANNEL_ENV,
  POST_CORE_UPDATE_ENV,
  POST_CORE_UPDATE_INSTALL_RECORDS_PATH_ENV,
  POST_CORE_UPDATE_RESULT_PATH_ENV,
  POST_CORE_UPDATE_STARTED_AT_ENV,
  POST_CORE_UPDATE_SOURCE_CONFIG_PATH_ENV,
  type PreUpdateConfigRestoreInput,
} from "../../infra/update-post-core-context.js";
import {
  createManagedUpdateRequesterAuthority,
  createManagedUpdateRequesterContinuationAuthority,
  resolveManagedUpdateRequester,
} from "../../infra/update-requester-authority.js";
import {
  isUpdateRunContinuationCandidate,
  recordedUpdateRunDrivers,
} from "../../infra/update-run-activity.js";
import { recordPostCoreUpdateEvidence } from "../../infra/update-run-interruption.js";
import { getUpdateRun, recordUpdateRunStep } from "../../infra/update-run-ledger.js";
import { loadPluginCohortRecovery } from "../../infra/update-run-recovery-store.js";
import { updateRunStepsFromResultStep } from "../../infra/update-run-step.js";
import type { UpdateRunResult } from "../../infra/update-runner-types.js";
import type { UpdateStepResult } from "../../infra/update-step-result.js";
import { loadInstalledPluginIndexInstallRecords } from "../../plugins/installed-plugin-index-records.js";
import { readPersistedInstalledPluginIndex } from "../../plugins/installed-plugin-index-store.js";
import { pluginIndexWriteLeaseOptions } from "../../plugins/plugin-lifecycle-lease-identity.js";
import { withPluginLifecycleLease } from "../../plugins/plugin-lifecycle-lease.js";
import { withCommandProcessScope } from "../../process/exec-spawn.js";
import { defaultRuntime } from "../../runtime.js";
import { isUnfencedUpdateDriver } from "../../state/openclaw-state-schema-publication.js";
import { VERSION } from "../../version.js";
import { parseUpdateTimeoutMs, readPackageVersion, type UpdateCommandOptions } from "./shared.js";
import { createUpdateCommandAuthority } from "./update-command-authority.js";
import {
  preparePostCorePluginConfig,
  persistValidatedDowngradeConfig,
  readPostCorePreUpdateSourceConfig,
  readUpdateConfigFileSnapshot,
  withUpdatePluginCohortConfigCapture,
} from "./update-command-config.js";
import { withUpdateCommandExecutor } from "./update-command-executor.js";
import {
  completePostCorePluginUpdate,
  runUpdateFinalizationDoctorInFreshProcess,
} from "./update-command-fresh-doctor.js";
import { settleUpdateDoctorMaintenance } from "./update-command-maintenance.js";
import { readPackageUpdateIdentity } from "./update-command-package-identity.js";
import {
  collectPostCorePluginAdvisories,
  createPostCorePluginUpdateResult,
  type PluginUpdateWarning,
} from "./update-command-plugins-internals.js";
import {
  updatePluginsAfterCoreUpdate,
  type PostCorePluginUpdateResult,
} from "./update-command-plugins.js";
import {
  readPostCorePluginInstallRecordsFile,
  resolvePostCoreUpdateHandoff,
  writePostCorePluginUpdateResultFile,
  writePostCoreUpdateFailureFile,
} from "./update-command-post-core.js";
import { UpdateCommandRecoveryPendingError } from "./update-command-recovery-error.js";
import { completeSourceUpdateRuntime } from "./update-command-runtime.js";

type ResumePostCoreUpdateParams = {
  root: string;
  channel: string | undefined;
  opts: UpdateCommandOptions;
  timeoutMs: number;
};

export async function resumePostCoreUpdate(params: ResumePostCoreUpdateParams): Promise<void> {
  try {
    const env = { ...process.env };
    const runId = env[UPDATE_RUN_ID_ENV]?.trim();
    // Capture before the first await, but identity is required only by legacy
    // child-owned completion; a modern parent's unchanged path needs no probe.
    let parent: HandoffProcessIdentity | undefined;
    let parentError: unknown;
    if (runId && !params.opts.run) {
      try {
        parent = createManagedHandoffProcessIdentityReader({ env }).processIdentity(process.ppid);
      } catch (error) {
        parentError = error;
      }
    }
    const { opts, parentOwnsCompletion } = await resolvePostCoreUpdateHandoff({
      opts: params.opts,
      resultPath: process.env[POST_CORE_UPDATE_RESULT_PATH_ENV],
    });
    const resumed = { ...params, opts, parentOwnsCompletion };
    const record =
      runId && !params.opts.run && !parentOwnsCompletion ? getUpdateRun(runId, { env }) : undefined;
    if (runId && !params.opts.run && !parentOwnsCompletion && !record) {
      throw new UpdateCommandRecoveryPendingError(
        "Post-core update run is unavailable; resume cannot verify its owner.",
      );
    }
    let completed: Awaited<ReturnType<typeof resumePostCoreUpdateInternal>>;
    if (runId && record) {
      const legacyPackageBridge = isUnfencedUpdateDriver(record.before.version);
      if (legacyPackageBridge && !parent) {
        throw new UpdateCommandRecoveryPendingError(
          "Legacy package parent identity is unavailable.",
          { cause: parentError },
        );
      }
      const inPostCore = (current: ReturnType<typeof getUpdateRun>) =>
        current?.status === "running" &&
        current.steps.findLast((entry) => entry.step === "openclaw doctor")?.status ===
          "completed" &&
        current.steps.findLast((entry) => entry.step === "post-update verification")?.status ===
          "in_progress";
      const root = resolveUpdateInstallRoot(params.root);
      const executingRoot = legacyPackageBridge
        ? resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url })
        : null;
      if (
        legacyPackageBridge &&
        (!inPostCore(record) || !executingRoot || !updateInstallRootsMatch(executingRoot, root))
      ) {
        throw new UpdateCommandRecoveryPendingError(
          "Legacy post-core update does not match its running installation.",
        );
      }
      const meta = legacyPackageBridge ? await readControlPlaneUpdateSentinelMeta(env) : undefined;
      const managedHandoff =
        legacyPackageBridge &&
        (env.OPENCLAW_UPDATE_RUN_HANDOFF === "1" || Boolean(meta?.handoffId || meta?.root));
      if (
        (meta?.runId && meta.runId !== runId) ||
        (managedHandoff && (!meta?.runId || !meta.handoffId || !meta.root))
      ) {
        throw new UpdateCommandRecoveryPendingError(
          "Legacy managed post-core handoff is incomplete or names another update run.",
        );
      }
      if (meta?.handoffId && meta.root) {
        const { assertManagedServiceUpdateHandoffRoot } =
          await import("../../infra/update-managed-service-handoff.js");
        // A release link and the release it selects are one installation; pass one spelling.
        const sameInstallation = (candidate: string | null) =>
          candidate && updateInstallRootsMatch(meta.root!, candidate) ? meta.root! : candidate;
        await assertManagedServiceUpdateHandoffRoot({
          expectedRoot: meta.root,
          root: sameInstallation(root)!,
          executingRoot: sameInstallation(executingRoot),
          postCore: true,
        });
      }
      completed = await withUpdateCommandExecutor(
        runId,
        async (executor) => {
          const fence = await executor.enter(root);
          const requester = resolveManagedUpdateRequester(record.origin.requester);
          const requesterAuthority = requester?.authorizationSource?.startsWith("profile:")
            ? await createManagedUpdateRequesterContinuationAuthority(
                requester,
                { runId, executor: fence },
                env,
              )
            : requester
              ? await createManagedUpdateRequesterAuthority(requester, env)
              : undefined;
          fence.assertCurrent();
          const current = getUpdateRun(runId, { env });
          if (!inPostCore(current) || current?.createdAtMs !== record.createdAtMs) {
            throw new UpdateCommandRecoveryPendingError(
              "Legacy post-core update changed during admission.",
            );
          }
          // Reuse the parent's row without admitting, adopting, or terminalizing another run.
          return await resumePostCoreUpdateInternal({
            ...resumed,
            ...(legacyPackageBridge &&
            current &&
            isUpdateRunContinuationCandidate(current, runId) &&
            !recordedUpdateRunDrivers(current).length
              ? {
                  legacyPostCore: {
                    createdAtMs: record.createdAtMs,
                    fence,
                  },
                }
              : {}),
            opts: {
              ...opts,
              run: {
                runId,
                env,
                busyTimeoutMs: params.timeoutMs,
                executorFence: fence,
                ...(requesterAuthority ? { requesterAuthority } : {}),
              },
            },
          });
        },
        legacyPackageBridge && parent
          ? {
              legacyPackageParent: parent,
              // Metadata correlates the shipped handoff, never substitutes for its
              // unchanged lease row and the captured live package parent's identity.
              ...(meta?.handoffId && meta.root
                ? { legacyPackageHandoff: { handoffId: meta.handoffId, root: meta.root } }
                : {}),
            }
          : undefined,
      );
    } else {
      completed = await resumePostCoreUpdateInternal(resumed);
    }
    const { pluginUpdate, result, assertRequesterCurrent } = completed;
    // Shipped parents may stop this child as soon as this file appears. Publish
    // only after the executor has joined its Doctor and released native custody.
    assertRequesterCurrent();
    if (process.env[POST_CORE_UPDATE_RESULT_PATH_ENV]) {
      await writePostCorePluginUpdateResultFile(
        process.env[POST_CORE_UPDATE_RESULT_PATH_ENV],
        pluginUpdate,
      );
    }
    if (params.opts.json && !process.env[POST_CORE_UPDATE_RESULT_PATH_ENV]) {
      defaultRuntime.writeJson(result);
    }
  } catch (error) {
    // Publish only after phase cleanup releases its leases. The parent owns
    // recovery and triage; inherited TTY output cannot serve as its error record.
    await writePostCoreUpdateFailureFile(
      process.env[POST_CORE_UPDATE_RESULT_PATH_ENV],
      error,
    ).catch((writeError: unknown) =>
      defaultRuntime.error(`Could not save post-update failure: ${String(writeError)}`),
    );
    throw error;
  }
  // A supplied executor belongs to the caller, which must settle it before exit.
  if (!params.opts.run?.executorFence) {
    defaultRuntime.exit(0);
  }
}

async function resumePostCoreUpdateInternal(
  params: ResumePostCoreUpdateParams & {
    parentOwnsCompletion: boolean;
    legacyPostCore?: DoctorMaintenanceParams["legacyPostCore"];
  },
): Promise<{
  pluginUpdate: PostCorePluginUpdateResult;
  result: UpdateRunResult;
  assertRequesterCurrent: () => void;
}> {
  const runId = process.env[UPDATE_RUN_ID_ENV]?.trim();
  const postCoreUpdate = process.env[POST_CORE_UPDATE_ENV] === "1";
  const { assertCurrent, assertRequesterCurrent } = createUpdateCommandAuthority(
    { opts: params.opts },
    "Post-core update",
  );
  assertCurrent?.();
  if (
    params.channel !== "stable" &&
    params.channel !== "extended-stable" &&
    params.channel !== "beta" &&
    params.channel !== "dev"
  ) {
    throw new Error("Missing post-core update channel context.");
  }
  const channel = params.channel;

  const requestedChannelInput = process.env[POST_CORE_UPDATE_REQUESTED_CHANNEL_ENV]?.trim() ?? "";
  const requestedChannel = requestedChannelInput
    ? normalizeUpdateChannel(requestedChannelInput)
    : null;
  if (requestedChannelInput && !requestedChannel) {
    throw new Error("Invalid post-core requested update channel context.");
  }

  process.env.OPENCLAW_COMPATIBILITY_HOST_VERSION =
    (await readPackageVersion(params.root)) ?? VERSION;
  assertCurrent?.();

  const { parentOwnsCompletion } = params;
  const doctorSteps: UpdateStepResult[] = [];
  const onDoctorStep = (step: UpdateStepResult) => {
    doctorSteps.push(step);
    const endedAtMs = Date.now();
    for (const row of updateRunStepsFromResultStep(step)) {
      const diagnostic = { ...row, endedAtMs };
      defaultRuntime.error(`[update resume] ${JSON.stringify(diagnostic)}`);
      if (runId) {
        try {
          recordUpdateRunStep(runId, diagnostic, params.opts.run ?? { env: process.env });
        } catch (error) {
          defaultRuntime.error(
            `Post-core Doctor evidence could not be saved: ${formatErrorMessage(error)}`,
          );
        }
      }
    }
  };
  let maintenance: Awaited<
    ReturnType<typeof import("../../commands/doctor-maintenance.js").beginDoctorMaintenance>
  >;
  let outcome: { pluginUpdate: PostCorePluginUpdateResult } | { error: unknown };
  let producedPluginUpdate: PostCorePluginUpdateResult | undefined;
  try {
    outcome = {
      pluginUpdate: await withCommandProcessScope(async () => {
        let doctorWarnings: PluginUpdateWarning[] = [];
        const recordDoctorWarnings = (
          additionalWarnings: string[] = [],
          pluginUpdate?: PostCorePluginUpdateResult,
        ) => {
          const warnings = [
            ...additionalWarnings,
            ...doctorWarnings.map((warning) => warning.message),
          ];
          if (!postCoreUpdate || !runId || (warnings.length === 0 && !pluginUpdate)) {
            return;
          }
          try {
            // Settled diagnostics survive later failure without claiming candidate completion.
            recordPostCoreUpdateEvidence(runId, { warnings, pluginUpdate });
          } catch (error) {
            defaultRuntime.error(
              `Post-core update evidence could not be saved: ${formatErrorMessage(error)} Update completion may require Doctor verification.`,
            );
          }
        };
        const onDoctorWarnings = (warnings: string[]) => {
          doctorWarnings.push(
            ...warnings.map((message) => ({
              reason: "doctor-advisory",
              message,
              guidance: ["Run `openclaw doctor --fix` after repairing the plugin."],
            })),
          );
          recordDoctorWarnings();
        };
        const doctorOptions = () => ({
          opts: params.opts,
          assertCurrent,
          root: params.root,
          yes: params.opts.yes === true,
          json: params.opts.json === true,
          timeoutMs: params.timeoutMs,
          onWarnings: onDoctorWarnings,
          onDoctorStep,
        });
        const { beginDoctorMaintenance } = await import("../../commands/doctor-maintenance.js");
        assertCurrent?.();
        maintenance = await beginDoctorMaintenance({
          // Parent-owned completion retains native service custody, not state admission.
          root: parentOwnsCompletion ? null : params.root,
          options: { repair: true, nonInteractive: true, json: params.opts.json },
          runtime: { ...defaultRuntime, log: defaultRuntime.error },
          ...(params.opts.run ? { assertCurrent } : {}),
          legacyPostCore: params.legacyPostCore,
        });
        // Each fresh Doctor holds its own database fences after admission. Release
        // this scope before unscoped requester policy reads reopen shared state.
        await maintenance?.releaseState();
        assertCurrent?.();
        await completeSourceUpdateRuntime({
          root: params.root,
          sourceRuntimePrepared: params.opts.sourceRuntimePrepared,
          timeoutMs: params.timeoutMs,
          assertCurrent,
        });
        assertCurrent?.();
        if (!parentOwnsCompletion) {
          // Shipped parents expect the child to prepare migration plugins and settle
          // Doctor before plugin config writes; Doctor owns that preparation and its guards.
          const warning = await runUpdateFinalizationDoctorInFreshProcess({
            ...doctorOptions(),
            phase: "post-plugin",
          });
          if (warning) {
            doctorWarnings.push(warning);
            recordDoctorWarnings();
          }
        }

        const configSnapshot = await readUpdateConfigFileSnapshot({
          skipPluginValidation: true,
          suppressFutureVersionWarning: true,
          observe: false,
        });
        const updateStartedAtMs = parseStrictPositiveInteger(
          process.env[POST_CORE_UPDATE_STARTED_AT_ENV] ?? "",
        );
        const preUpdateSourceConfig = await readPostCorePreUpdateSourceConfig({
          sourceConfigPath: process.env[POST_CORE_UPDATE_SOURCE_CONFIG_PATH_ENV],
          currentSnapshot: configSnapshot,
          updateStartedAtMs,
        });
        const parentPluginInstallRecords = await readPostCorePluginInstallRecordsFile(
          process.env[POST_CORE_UPDATE_INSTALL_RECORDS_PATH_ENV],
        );
        assertCurrent?.();
        let { pluginUpdate } = await convergePostCoreUpdatePlugins({
          ...params,
          channel,
          requestedChannel,
          preUpdateConfig: preUpdateSourceConfig,
          parentPluginInstallRecords,
          updateStartedAtMs,
          assertCurrent,
        });
        producedPluginUpdate = pluginUpdate;
        // Shipped parents can stop the child as soon as its result appears.
        // Their completion stays here, after the producer releases its lease.
        if (!parentOwnsCompletion) {
          const completed = await completePostCorePluginUpdate({
            ...doctorOptions(),
            pluginUpdate,
          });
          pluginUpdate = completed.pluginUpdate;
          const retiredWarnings = readRetiredPluginVersionDriftWarnings(
            doctorWarnings.map((warning) => warning.message),
            pluginUpdate,
          );
          doctorWarnings = doctorWarnings.filter(
            (warning) => !retiredWarnings.has(warning.message),
          );
          recordDoctorWarnings(
            collectPostCorePluginAdvisories(
              pluginUpdate,
              doctorWarnings.map(({ message }) => message),
            ),
            pluginUpdate,
          );
        }
        // Only the target process may restamp an unchanged downgrade config.
        const finalSnapshot = await readConfigFileSnapshot({ observe: false });
        assertCurrent?.();
        await persistValidatedDowngradeConfig(finalSnapshot, assertCurrent);
        assertCurrent?.();
        return doctorWarnings.length
          ? {
              ...pluginUpdate,
              status: pluginUpdate.status === "error" ? "error" : "warning",
              warnings: [...(pluginUpdate.warnings ?? []), ...doctorWarnings],
            }
          : pluginUpdate;
      }),
    };
  } catch (error) {
    outcome =
      error instanceof DoctorMaintenanceRefusalError && error.refusal.kind === "deferred"
        ? {
            pluginUpdate: {
              ...(producedPluginUpdate ?? createPostCorePluginUpdateResult({ status: "warning" })),
              status: "warning",
              warnings: [
                ...(producedPluginUpdate?.warnings ?? []),
                {
                  reason: "doctor-advisory",
                  message: error.message,
                  guidance: [
                    "After other OpenClaw processes release state, run `openclaw doctor --fix`.",
                  ],
                },
              ],
            },
          }
        : { error };
  }
  // A legacy parent can terminate this child as soon as its result appears.
  // Settle child work and restore service custody before publishing either outcome.
  if (maintenance) {
    const owned = maintenance;
    outcome = await settleUpdateDoctorMaintenance(
      outcome,
      async () =>
        owned.finish(
          (await readConfigFileSnapshot({ skipPluginValidation: true, observe: false })).config,
        ),
      () => owned.release(),
      "Post-core update and service restoration failed",
    );
  }
  if ("error" in outcome) {
    throw outcome.error;
  }
  const { pluginUpdate } = outcome;
  assertCurrent?.();
  const result: UpdateRunResult = {
    status: pluginUpdate.status === "error" ? "error" : "ok",
    mode: "unknown",
    root: params.root,
    runId,
    steps: [...doctorSteps, ...(pluginUpdate.doctorLint ? [pluginUpdate.doctorLint] : [])],
    durationMs: 0,
    postUpdate: { plugins: pluginUpdate },
  };
  if (postCoreUpdate && runId) {
    try {
      recordPostCoreUpdateEvidence(runId, {
        candidate:
          pluginUpdate.status !== "error"
            ? await readPackageUpdateIdentity(params.root)
            : undefined,
        warnings: collectPostCorePluginAdvisories(pluginUpdate),
        pluginUpdate,
        doctorLint: pluginUpdate.doctorLint,
      });
    } catch (error) {
      defaultRuntime.error(
        `Post-core update evidence could not be saved: ${formatErrorMessage(error)} Update completion may require Doctor verification.`,
      );
    }
  }
  assertCurrent?.();
  return { pluginUpdate, result, assertRequesterCurrent };
}

/** Shared plugin producer; entry points retain runtime preparation and completion ownership. */
export async function convergePostCoreUpdatePlugins(params: {
  root: string;
  channel: UpdateChannel;
  requestedChannel: UpdateChannel | null;
  opts: UpdateCommandOptions;
  timeoutMs: number;
  preUpdateConfig?: PreUpdateConfigRestoreInput;
  parentPluginInstallRecords?: Record<string, PluginInstallRecord>;
  /** Only an explicitly forwarded update start makes an empty index authoritative. */
  updateStartedAtMs?: number;
  assertCurrent?: () => void;
  requiresCohort?: boolean;
}): Promise<{
  pluginUpdate: PostCorePluginUpdateResult;
  configSnapshot: Awaited<ReturnType<typeof readConfigFileSnapshot>>;
}> {
  const { assertCurrent } = params;
  assertCurrent?.();
  // Shipped parents that predate the run ledger never pass a run id, so they
  // cannot provide an executor or a plugin cohort; they keep plain convergence.
  const runlessLegacyParent =
    !params.opts.run && !process.env[UPDATE_RUN_ID_ENV]?.trim() && !params.requiresCohort;
  if (
    (params.requiresCohort || process.env[POST_CORE_UPDATE_ENV] === "1") &&
    !params.opts.run?.executorFence &&
    !runlessLegacyParent
  ) {
    throw new UpdateCommandRecoveryPendingError(
      "Plugin cohort convergence requires its live outer update executor.",
    );
  }
  return await withUpdatePluginCohortConfigCapture(params.opts, () =>
    withPluginLifecycleLease({ assertCurrent, ...pluginIndexWriteLeaseOptions }, async () => {
      // Entry points complete runtime artifacts and any legacy pre-convergence
      // Doctor before capturing config. This phase consumes that committed generation.
      const preparedConfig = await preparePostCorePluginConfig({
        requestedChannel: params.requestedChannel,
        preUpdateConfig: params.preUpdateConfig,
        suppressFutureVersionWarning: true,
        observe: false,
        assertCurrent,
      });
      // The updated doctor may have repaired or removed plugin installs before this process resumed.
      const currentPluginInstallRecords = await loadInstalledPluginIndexInstallRecords();
      const persistedPluginIndex = params.parentPluginInstallRecords
        ? await readPersistedInstalledPluginIndex()
        : null;
      assertCurrent?.();
      const currentIndexIsAuthoritative =
        Object.keys(currentPluginInstallRecords).length > 0 ||
        Boolean(
          persistedPluginIndex &&
          params.updateStartedAtMs !== undefined &&
          persistedPluginIndex.generatedAtMs >= params.updateStartedAtMs,
        );
      const pluginInstallRecords = currentIndexIsAuthoritative
        ? currentPluginInstallRecords
        : (params.parentPluginInstallRecords ?? currentPluginInstallRecords);

      const pluginUpdate = await updatePluginsAfterCoreUpdate({
        root: params.root,
        channel: params.channel,
        ...preparedConfig,
        json: params.opts.json,
        acceptCapabilities: params.opts.acceptCapabilities,
        timeoutMs: params.timeoutMs,
        workTimeoutMs: parseUpdateTimeoutMs(params.opts.timeout) ?? null,
        pluginInstallRecords,
        assertCurrent,
        // An unchanged core copies its originals once plugins changed, before records publish.
        ...(params.opts.run?.captureOriginal
          ? { beforeRecordPublication: params.opts.run.captureOriginal }
          : {}),
        // Shipped post-core markers predate cohort capture. A real retained pair
        // still selects its owner; only the originating outer caller requires one.
        ...(params.opts.run?.executorFence &&
        (params.requiresCohort ||
          loadPluginCohortRecovery(params.opts.run.runId, { env: params.opts.run.env }))
          ? {
              cohort: {
                runId: params.opts.run.runId,
                env: params.opts.run.env,
                fence: params.opts.run.executorFence,
              },
            }
          : {}),
      });
      assertCurrent?.();
      return { pluginUpdate, configSnapshot: preparedConfig.configSnapshot };
    }),
  );
}
