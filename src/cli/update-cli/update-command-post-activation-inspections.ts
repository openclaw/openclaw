import { resolveOpenClawCliInvocation } from "../../../cli-invocation.mjs";
import {
  UPDATE_IN_PROGRESS_ENV,
  UPDATE_PARENT_RUNS_POST_ACTIVATION_INSPECTIONS_ENV,
  UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE_ENV,
  UPDATE_POST_CORE_CONVERGENCE_ENV,
} from "../../commands/doctor/shared/update-phase.js";
import { resolveStateDir } from "../../config/paths.js";
import { resolveGatewayInstallEntrypoint } from "../../daemon/gateway-entrypoint.js";
import { resolveRuntimeCompilerArgs } from "../../infra/runtime-worker-url.js";
import { parseUpdateDoctorLintReport } from "../../infra/update-doctor-lint.js";
import {
  UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH_ENV,
  UpdateDoctorDeferredInspectionCheckIdsSchema,
} from "../../infra/update-doctor-result.js";
import type { UpdateRunResult } from "../../infra/update-runner-types.js";
import type { UpdateStepResult } from "../../infra/update-step-result.js";
import { redactSupportString } from "../../logging/diagnostic-support-redaction.js";
import { formatCommandOutput, formatCommandResult } from "../../process/command-error.js";
import { hasCommandProcessCleanupError } from "../../process/exec-result.js";
import { runUtf8CommandWithTimeout } from "../../process/exec.js";
import { defaultRuntime } from "../../runtime.js";
import { quoteCliArg, quotePowerShellArg } from "../quote-cli-arg.js";
import { resolveNodeRunner } from "./shared.js";
import {
  disableUpdatedPackageCompileCacheEnv,
  stripGatewayServiceMarkerEnv,
  withOwnedManagedUpdateEnv,
} from "./update-command-service-env.js";

const POST_ACTIVATION_INSPECTIONS_STEP = "post-activation doctor inspections";

/**
 * Runs the optional Doctor inspections that the update Doctor deferred out of the
 * stopped window. The Gateway is already serving; findings stay advisory.
 */
export async function runPostActivationInspections(params: {
  root: string;
  gatewayReady: boolean;
  result: UpdateRunResult;
  timeoutMs?: number;
  nodeRunner?: string;
  ownedManagedUpdateEnv?: NodeJS.ProcessEnv;
}): Promise<UpdateRunResult> {
  const step: UpdateStepResult = {
    name: POST_ACTIVATION_INSPECTIONS_STEP,
    command: "doctor --lint --json --severity-min info",
    cwd: params.root,
    durationMs: 0,
    exitCode: null,
  };
  const startedAt = Date.now();
  const incomplete = (reason: string): UpdateRunResult => {
    step.advisory = {
      kind: "recoverable-maintenance",
      message: `Deferred Doctor inspections did not complete after restart (${reason}). Run \`openclaw doctor --lint --all --severity-min info\` to inspect them.`,
    };
    defaultRuntime.error(step.advisory.message);
    return { ...params.result, steps: [...params.result.steps, step] };
  };
  if (!params.gatewayReady) {
    return incomplete("Gateway readiness was not verified");
  }
  try {
    // The last target Doctor owns this policy; the replaced parent graph does not.
    const inlineReceipt = params.result.postUpdate?.plugins?.doctorLint?.deferredInspectionCheckIds;
    const selectors = UpdateDoctorDeferredInspectionCheckIdsSchema.safeParse(
      inlineReceipt !== undefined
        ? inlineReceipt
        : params.result.steps.findLast(
            (candidate) => candidate.deferredInspectionCheckIds !== undefined,
          )?.deferredInspectionCheckIds,
    );
    if (!selectors.success) {
      return incomplete("the target Doctor did not report usable deferred inspection selectors");
    }
    const checkIds = selectors.data;
    if (checkIds.length === 0) {
      return params.result;
    }
    const args = [
      "doctor",
      "--lint",
      "--json",
      ...checkIds.map((id) => `--only=${id}`),
      "--severity-min",
      "info",
    ];
    const quote = process.platform === "win32" ? quotePowerShellArg : quoteCliArg;
    step.command = args.map(quote).join(" ");
    const entryPath = await resolveGatewayInstallEntrypoint(params.root);
    if (!entryPath) {
      return incomplete("updated OpenClaw entrypoint not found");
    }
    const execution = await withOwnedManagedUpdateEnv(params.ownedManagedUpdateEnv, () => {
      // An operator lint against the running install, not another update phase.
      const baseEnv = stripGatewayServiceMarkerEnv(
        disableUpdatedPackageCompileCacheEnv(process.env),
      );
      for (const key of [
        UPDATE_IN_PROGRESS_ENV,
        UPDATE_POST_CORE_CONVERGENCE_ENV,
        UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE_ENV,
        UPDATE_PARENT_RUNS_POST_ACTIVATION_INSPECTIONS_ENV,
        UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH_ENV,
      ]) {
        delete baseEnv[key];
      }
      const nodeRunner = params.nodeRunner ?? resolveNodeRunner();
      const invocation = resolveOpenClawCliInvocation({
        execPath: nodeRunner,
        entryPath,
        execArgv: resolveRuntimeCompilerArgs(nodeRunner),
        args,
      });
      return runUtf8CommandWithTimeout([invocation.command, ...invocation.args], {
        cwd: params.root,
        timeoutMs: params.timeoutMs,
        killProcessTree: true,
        requireProcessTreeExtinction: true,
        input: "",
        maxOutputBytes: 4 * 1024 * 1024,
        outputCapture: "head",
        terminateOnOutputLimit: true,
        baseEnv,
      });
    });
    step.exitCode = execution.code;
    step.termination = execution.termination;
    step.signal = execution.signal;
    step.killed = execution.killed;
    step.outputLimitExceeded = execution.outputLimitExceeded;
    const stderr = redactSupportString(
      execution.stderr,
      { env: process.env, stateDir: resolveStateDir() },
      { maxLength: Number.MAX_SAFE_INTEGER },
    );
    step.stderrTail = formatCommandOutput(stderr, 2_000);
    // Lint exits 1 when it reports a warning; any other outcome left checks unfinished.
    if (
      (execution.code !== 0 && execution.code !== 1) ||
      execution.termination !== "exit" ||
      execution.outputLimitExceeded
    ) {
      return incomplete(
        formatCommandResult("Doctor lint", {
          ...execution,
          stdout: "",
          stderr: formatCommandOutput(stderr, 384),
        }),
      );
    }
    const report = parseUpdateDoctorLintReport(execution.stdout);
    step.doctorLintFindings = report.doctorLintFindings;
    if (report.checksRun !== new Set(checkIds).size) {
      return incomplete("the target lint did not run every deferred inspection");
    }
    // An empty pending set proves every deferred check ran, including advisory findings.
    step.deferredInspectionCheckIds = [];
    const warnings = report.doctorLintFindings
      .filter((finding) => finding.severity !== "info")
      .map((finding) => `${finding.checkId}: ${finding.message}`);
    step.warnings = warnings;
    if (report.doctorLintFindings.length > 0) {
      step.advisory = {
        kind: "recoverable-maintenance",
        message:
          warnings.length > 0
            ? `Doctor inspections reported ${warnings.length} advisory finding${warnings.length === 1 ? "" : "s"} after restart. Run \`openclaw doctor --lint --all --severity-min info\` to inspect them.`
            : "Doctor inspections completed with informational findings. Run `openclaw doctor --lint --all --severity-min info` to see them.",
      };
    }
    return { ...params.result, steps: [...params.result.steps, step] };
  } catch (error) {
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    return incomplete(error instanceof Error ? error.message : String(error));
  } finally {
    step.durationMs = Date.now() - startedAt;
  }
}
