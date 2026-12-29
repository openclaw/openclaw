import { theme } from "../../../packages/terminal-core/src/theme.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { collectNestedErrorCandidates } from "../../infra/error-graph-internal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { SystemdProfileConflictError } from "../../infra/gateway-supervision.js";
import { readPackageVersion } from "../../infra/package-json.js";
import {
  resolveManagedServiceUpdateFailureExitCode,
  UPDATE_RUN_ID_ENV,
} from "../../infra/update-control-plane-sentinel.js";
import { readDevUpdateTarget } from "../../infra/update-dev-target.js";
import {
  isMainPackageTarget,
  resolveGlobalInstallSpec,
  verifyPackageUpdateRecovery,
} from "../../infra/update-global.js";
import { isCurrentManagedServiceUpdateHandoffProcess } from "../../infra/update-managed-service-handoff-current.js";
import { UpdateRunAdmissionBusyError } from "../../infra/update-run-admission.js";
import { getUpdateRun, recordUpdateRunPhase } from "../../infra/update-run-ledger.js";
import { assertUpdateRecoveryAdmission } from "../../infra/update-run-recovery-admission.js";
import { DEFAULT_UPDATE_STEP_TIMEOUT_MS } from "../../infra/update-run-timeouts.js";
import { readCurrentGitUpdateRecovery } from "../../infra/update-runner-git-recovery.js";
import type { UpdateRunResult } from "../../infra/update-runner-types.js";
import { SystemPackageOwnershipError } from "../../infra/update-system-package-ownership.js";
import { hasCommandProcessCleanupError } from "../../process/exec-result.js";
import { defaultRuntime } from "../../runtime.js";
import {
  isNodeOnlyUpdateInstallation,
  readNodeOnlyPendingTrial,
} from "../../update/installation-identity.js";
import { hasReleaseUpdateOwner, type Trial } from "../../update/store.js";
import { formatCliCommand } from "../command-format.js";
import { exitCliAfterOutput } from "../one-shot-exit.js";
import { prepareResult, printResult } from "./progress.js";
import {
  assertGlobalUpdateOwner,
  assertMacosGitForUnownedCheckout,
  parseUpdateTimeoutMs,
  normalizeTag,
  UpdatePreMutationError,
  type UpdateCommandOptions,
} from "./shared.js";
import { findSystemServicePackageUnit } from "./update-command-admit-service-account.js";
import { resolveUpdateOwnershipFailure } from "./update-command-config-failure.js";
import { readUpdateChannelConfig } from "./update-command-config.js";
import {
  createPreMutationUpdateResult,
  createUpdateCommandFailureResult,
  reportUpdateCommandPendingRecovery,
  UnreportedUpdateAdmissionOutcome,
  type UpdateAdmissionReportParams,
  UpdateCommandFailure,
  UpdateCommandPendingRecoveryFailure,
  writeControlPlaneUpdateRestartSentinelBestEffort,
} from "./update-command-result.js";
import { completeUpdateCommandRun, type prepareUpdateCommand } from "./update-command-run.js";
import {
  resolveServiceRefreshEnv,
  withOwnedManagedUpdateEnv,
} from "./update-command-service-env.js";
import { GatewayServiceUpdateOwnershipError } from "./update-command-service-plan.js";

type Run = NonNullable<UpdateCommandOptions["run"]>;

async function assertReleaseUpdateAdmission(
  params: Parameters<typeof assertGlobalUpdateOwner>[0] &
    Pick<UpdateAdmissionReportParams, "opts" | "controlPlaneUpdateSentinelMeta">,
): Promise<void> {
  try {
    await assertGlobalUpdateOwner(params);
    if (params.installKind === "package") {
      await assertMacosGitForUnownedCheckout(params);
    }
  } catch (error) {
    if (!(error instanceof UpdatePreMutationError)) {
      throw error;
    }
    return await reportUnreportedUpdateAdmissionOutcome(
      new UnreportedUpdateAdmissionOutcome(
        {
          root: params.root,
          installKind: params.installKind,
          reason: error.reason,
          message: error.message,
          opts: params.opts,
          controlPlaneUpdateSentinelMeta: params.controlPlaneUpdateSentinelMeta,
        },
        error.reason === "git-version-unsupported" ? undefined : { exitCode: 0 },
      ),
    );
  }
}

function assertReleaseOptions(opts: UpdateCommandOptions, firstDevSwitch = false) {
  if (opts.reapplyLocalOverrides && !firstDevSwitch) {
    throw new Error(
      "--reapply-local-overrides is not supported by prepared-release updates. Save your local dist edits, update without this flag, then reapply the overrides by hand. See https://docs.openclaw.ai/install/updating#local-packaged-code-overrides",
    );
  }
  if (opts.fullIntegrityCheck) {
    if (firstDevSwitch) {
      const keep = opts.reapplyLocalOverrides ? "; keep --reapply-local-overrides" : "";
      throw new Error(
        `The first switch to dev cannot run full migration checks. Retry without --full-integrity-check${keep}. After the dev Gateway starts, run \`openclaw doctor --fix --full-integrity-check\` for any remaining migrations. Doctor does not recheck completed migrations or scan an already-current database.`,
      );
    }
    throw new Error(
      "--full-integrity-check is not supported by prepared-release updates. Run openclaw doctor --fix --full-integrity-check separately for full checks during migrations, then update without this flag. Doctor does not scan an already-current database as a separate verification job.",
    );
  }
}

export function resolveReleasePackageTag(tag: string | null) {
  const requested = tag ?? "";
  const spec = resolveGlobalInstallSpec({ packageName: "openclaw", tag: requested });
  return spec === `openclaw@${requested}` ? (tag ?? undefined) : spec;
}

export async function tryRunReleaseUpdateCommand(
  opts: UpdateCommandOptions,
  prepared: NonNullable<Awaited<ReturnType<typeof prepareUpdateCommand>>> & {
    nodeOnlyTrial?: Trial;
    preparesRelease?: boolean;
  },
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const operatorEnv = resolveServiceRefreshEnv(process.env);
  return await withOwnedManagedUpdateEnv(env, async () => {
    const channelConfig = await readUpdateChannelConfig(false, {
      dryRun: opts.dryRun,
      tolerateReadFailure: opts.dryRun,
    });
    const tagOverride = normalizeTag(opts.tag);
    const switching =
      prepared.installKind === "package" &&
      (prepared.requestedChannel ?? (tagOverride ? null : channelConfig.storedChannel)) === "dev";
    const releaseRoute =
      (prepared.installKind === "package" && (switching || !isMainPackageTarget(tagOverride))) ||
      (prepared.installKind === "git" && prepared.requestedChannel !== "extended-stable");
    const owned = await hasReleaseUpdateOwner(env);
    const legacyRoute = (resident: boolean) => {
      if (resident && !opts.dryRun) {
        const channel = switching ? "dev" : opts.channel;
        const route = channel ? `--channel ${channel}` : "--tag main";
        throw new Error(
          `The resident launcher owns this installation. ${route} requires the in-place installer, which cannot replace it. To update the current installation instead, run: ${formatCliCommand("openclaw update", env)}`,
        );
      }
      return false;
    };
    if (!releaseRoute) {
      return legacyRoute(owned);
    }
    const resume = prepared.controlPlaneUpdateSentinelMeta?.historicalDev;
    if (!resume && prepared.installKind === "package") {
      prepared.nodeOnlyTrial =
        owned && !switching
          ? await readNodeOnlyPendingTrial(prepared.discoveredRoot, env)
          : undefined;
      if (owned ? prepared.nodeOnlyTrial : await isNodeOnlyUpdateInstallation(env)) {
        return false;
      }
    }
    if (opts.dryRun) {
      const root = prepared.servicePlan?.rootRedirect?.root ?? prepared.discoveredRoot;
      prepared.preparesRelease = !(await findSystemServicePackageUnit(env, root));
      return false;
    }
    const helper =
      switching &&
      (await isCurrentManagedServiceUpdateHandoffProcess({
        root: prepared.discoveredRoot,
        runId: opts.run?.runId ?? env[UPDATE_RUN_ID_ENV],
        env,
      }));
    if (resume) {
      const pin = prepared.devTarget ?? readDevUpdateTarget();
      if (!helper || pin?.mode !== "detached" || pin.ref !== resume.sha) {
        throw new UpdatePreMutationError(
          "invalid-dev-target",
          "The native helper does not own this historical Git selection. Retry the original update.",
        );
      }
      prepared.devTarget = { ...pin, cursor: resume.cursor };
    }
    if (helper) {
      return legacyRoute(owned);
    }
    await assertReleaseUpdateAdmission({
      root: prepared.discoveredRoot,
      installKind: prepared.installKind,
      timeoutMs:
        prepared.timeoutMs ?? resolveTimeoutMs("infra.update-step", DEFAULT_UPDATE_STEP_TIMEOUT_MS),
      pkgOwnership: prepared.pkgOwnership,
      opts,
      controlPlaneUpdateSentinelMeta: prepared.controlPlaneUpdateSentinelMeta,
    });
    if (!switching) {
      assertReleaseOptions(opts);
    }
    await assertUpdateRecoveryAdmission();
    const devTarget = switching ? (prepared.devTarget ?? readDevUpdateTarget()) : undefined;
    const { runReleaseUpdateCli } = await import("../../update/cli.js");
    let tag: string | undefined;
    let gitTag: string | undefined;
    if (
      !switching &&
      (prepared.installKind === "package" ||
        prepared.requestedChannel === "stable" ||
        prepared.requestedChannel === "beta")
    ) {
      tag = resolveReleasePackageTag(tagOverride);
    } else if (!switching) {
      const { resolveGitReleaseTag } = await import("../../update/target.js");
      gitTag = resolveGitReleaseTag(opts);
    }
    await runReleaseUpdateCli({
      json: Boolean(opts.json),
      restart: prepared.shouldRestart,
      runningRoot: prepared.discoveredRoot,
      operatorEnv,
      firstDevSwitch: switching
        ? {
            devTarget,
            reapplyLocalOverrides: opts.reapplyLocalOverrides,
            assertOptions: () => assertReleaseOptions(opts, true),
          }
        : undefined,
      channel: prepared.requestedChannel ?? undefined,
      storedChannel: channelConfig.storedChannel ?? undefined,
      sha: opts.sha,
      tag,
      gitTag,
      yes: Boolean(opts.yes),
      timeoutMs: prepared.timeoutMs,
      acceptCapabilities: Boolean(opts.acceptCapabilities),
    });
    return true;
  });
}

export async function withUpdateAdmissionReporting<T>(
  opts: UpdateCommandOptions,
  admit: () => Promise<T>,
  mode: "unknown" | "finalize" = "unknown",
): Promise<T> {
  const startedAt = Date.now();
  try {
    return await admit();
  } catch (cause) {
    const error =
      cause instanceof SystemdProfileConflictError
        ? new GatewayServiceUpdateOwnershipError(
            cause.message,
            cause,
            undefined,
            "service-mutation-refused",
          )
        : cause;
    if (
      error instanceof UpdateRunAdmissionBusyError ||
      (error instanceof SystemPackageOwnershipError && error.owned)
    ) {
      const result = {
        status: "skipped",
        mode,
        reason: error.reason,
        steps: [],
        durationMs: Date.now() - startedAt,
        ...(opts.dryRun ? { dryRun: true } : {}),
        notes: [error.message],
      };
      if (opts.json) {
        defaultRuntime.writeJson(result);
      } else {
        defaultRuntime.log(theme.warn(error.message));
      }
      return exitCliAfterOutput(defaultRuntime, result.mode === "finalize" ? 1 : 0);
    }
    if (error instanceof UpdateCommandPendingRecoveryFailure) {
      return reportUpdateCommandPendingRecovery(error, opts);
    }
    if (
      !opts.json &&
      error instanceof GatewayServiceUpdateOwnershipError &&
      error.cause instanceof SystemdProfileConflictError
    ) {
      const { problem, nextAction } = error.cause;
      defaultRuntime.error(`${problem}\nNext: ${nextAction}`);
      return exitCliAfterOutput(defaultRuntime, 1);
    }
    const ownershipFailure = !hasCommandProcessCleanupError(error)
      ? resolveUpdateOwnershipFailure(error)
      : undefined;
    if (
      !(error instanceof GatewayServiceUpdateOwnershipError) &&
      !(error instanceof SystemPackageOwnershipError) &&
      !(
        error instanceof UpdatePreMutationError &&
        (error.reason === "config-read-failed" || error.reason === "invalid-config")
      ) &&
      !ownershipFailure
    ) {
      throw error;
    }
    const message =
      ownershipFailure?.message ??
      (error instanceof SystemPackageOwnershipError || error instanceof UpdatePreMutationError
        ? error.message
        : error instanceof GatewayServiceUpdateOwnershipError
          ? `${error.message} Run \`openclaw gateway status --deep\` from the service's owning account before retrying.`
          : undefined);
    if (opts.json) {
      defaultRuntime.error(message);
    }
    await printResult(
      createUpdateCommandFailureResult({
        mode: "unknown",
        admission: true,
        failure: { cause: error },
        durationMs: 0,
      }),
      opts,
      {
        readHistory: false,
        nextAction:
          ownershipFailure?.nextAction ??
          (error instanceof UpdatePreMutationError ? (error.nextAction ?? message) : message),
      },
    );
    return exitCliAfterOutput(defaultRuntime, 1);
  }
}

export function resolveUnreportedUpdateAdmissionReport(
  error: unknown,
  outcome: UnreportedUpdateAdmissionOutcome,
): UpdateAdmissionReportParams {
  if (error === outcome) {
    return outcome.report;
  }
  return {
    ...outcome.report,
    reason: "update-admission-cleanup-failed",
    failureFacts: outcome.report.failureFacts ?? [
      {
        check: outcome.report.reason,
        code: outcome.report.reason,
        message: outcome.report.message,
      },
    ],
    stepResult: outcome.report.stepResult ? { steps: outcome.report.stepResult.steps } : undefined,
    message: collectNestedErrorCandidates(error)
      .filter((candidate) => candidate instanceof Error)
      .slice(0, 8)
      .map((candidate) => formatErrorMessage(candidate).slice(0, 2_000))
      .join("\n"),
  };
}

export async function prepareUnreportedUpdateAdmissionOutcome(
  error: unknown,
  run?: Run,
  assertCurrent?: () => void,
  detached = false,
): Promise<{ result: UpdateRunResult; exitCode: number; publish: () => UpdateRunResult }> {
  const outcome = collectNestedErrorCandidates(error).find(
    (candidate) => candidate instanceof UnreportedUpdateAdmissionOutcome,
  );
  if (!outcome) {
    throw error;
  }
  const cleanupFailed = error !== outcome;
  const params = resolveUnreportedUpdateAdmissionReport(error, outcome);
  const { result, publish } = await preparePreMutationUpdateOutcome(
    {
      ...params,
      ...(run ? { opts: { ...params.opts, run } } : {}),
    },
    async () => ({
      status: !cleanupFailed && outcome.skipped ? "skipped" : "error",
      ...(cleanupFailed
        ? { recovery: { serviceRestartSafe: false, reason: "runtime-verification-failed" } }
        : {}),
    }),
    assertCurrent,
    detached,
  );
  const exitCode =
    !cleanupFailed && outcome.skipped
      ? outcome.skipped.exitCode
      : cleanupFailed
        ? 1
        : resolveManagedServiceUpdateFailureExitCode(result);
  return { result, exitCode, publish };
}

export async function publishUnreportedUpdateAdmissionOutcome(
  error: unknown,
  run?: Run,
  detached = false,
): Promise<{ result: UpdateRunResult; exitCode: number }> {
  const { result, exitCode, publish } = await prepareUnreportedUpdateAdmissionOutcome(
    error,
    run,
    undefined,
    detached,
  );
  publish();
  return { result, exitCode };
}

export async function reportUnreportedUpdateAdmissionOutcome(
  error: unknown,
  options: { detached?: boolean } = {},
): Promise<never> {
  const { exitCode } = await publishUnreportedUpdateAdmissionOutcome(
    error,
    undefined,
    options.detached,
  );
  return exitCliAfterOutput(defaultRuntime, exitCode);
}

export async function reportPreMutationUpdateResult(
  params: UpdateAdmissionReportParams & { status?: "error" | "skipped" },
): Promise<never> {
  const result = await publishPreMutationUpdateOutcome(params, async () => ({
    status: params.status ?? "error",
    ...(params.opts.dryRun !== true && params.status !== "skipped"
      ? {
          recovery: await (params.installKind === "git"
            ? readCurrentGitUpdateRecovery(params.root, parseUpdateTimeoutMs(params.opts.timeout))
            : verifyPackageUpdateRecovery(params.root)),
        }
      : {}),
  }));
  if (!params.opts.run && params.opts.dryRun && params.reason === "invalid-dev-target") {
    return exitCliAfterOutput(defaultRuntime, 1);
  }
  throw new UpdateCommandFailure(
    result,
    params.status === "skipped" ? 0 : resolveManagedServiceUpdateFailureExitCode(result),
    params.message,
  );
}

async function publishPreMutationUpdateOutcome(
  params: UpdateAdmissionReportParams,
  prepareOutcome: () => Promise<Pick<UpdateRunResult, "status" | "recovery">>,
): Promise<UpdateRunResult> {
  const prepared = await preparePreMutationUpdateOutcome(params, prepareOutcome);
  return prepared.publish();
}

async function preparePreMutationUpdateOutcome(
  params: UpdateAdmissionReportParams,
  prepareOutcome: () => Promise<Pick<UpdateRunResult, "status" | "recovery">>,
  assertCurrent?: () => void,
  detached = false,
): Promise<{ result: UpdateRunResult; publish: () => UpdateRunResult }> {
  assertCurrent?.();
  const malformedPreview = params.opts.dryRun === true && params.malformedPreview === true;
  const run = detached || malformedPreview ? undefined : params.opts.run;
  const active = run ? getUpdateRun(run.runId, { env: run.env }) : undefined;
  const nextAction = params.nextAction ?? params.message;
  if (run && active && nextAction) {
    recordUpdateRunPhase(
      run.runId,
      active.phase,
      {
        origin: { nextAction },
        ...(params.installKind !== "unknown" ? { target: { kind: params.installKind } } : {}),
      },
      run,
    );
  }
  const outcome = await prepareOutcome();
  assertCurrent?.();
  const before =
    params.before ??
    (!detached && outcome.status === "skipped"
      ? { version: await readPackageVersion(params.root) }
      : undefined);
  assertCurrent?.();
  const captured = createPreMutationUpdateResult({ ...params, before }, outcome, active?.phase);
  const result = completeUpdateCommandRun(captured, run, {
    refusedPreview: params.opts.dryRun && outcome.status === "error",
  });
  if (!detached && params.opts.dryRun !== true) {
    await writeControlPlaneUpdateRestartSentinelBestEffort({
      meta: params.controlPlaneUpdateSentinelMeta,
      result,
      jsonMode: Boolean(params.opts.json),
      env: run?.env,
    });
    assertCurrent?.();
  }
  const stderrOnly =
    (params.opts.dryRun || (params.opts.run && !params.opts.json)) &&
    params.reason === "invalid-dev-target" &&
    params.message;
  const emit = stderrOnly
    ? undefined
    : await prepareResult(
        result,
        params.opts,
        {
          nextAction,
          ...(detached || malformedPreview ? { readHistory: false } : {}),
        },
        assertCurrent,
      );
  assertCurrent?.();
  return {
    result,
    publish: () => {
      if (params.message && (stderrOnly || params.opts.json)) {
        defaultRuntime.error(params.message);
      }
      emit?.();
      return result;
    },
  };
}
