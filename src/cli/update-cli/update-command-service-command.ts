import path from "node:path";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import { resolveOpenClawCliInvocation } from "../../../cli-invocation.mjs";
import { buildGatewayInstallPlan } from "../../commands/daemon-install-helpers.js";
import { resolveGatewayInstallEntrypoint } from "../../daemon/gateway-entrypoint.js";
import {
  readDaemonRuntimePinForInstall,
  withDaemonRuntimePinMigration,
} from "../../daemon/runtime-pin-state.js";
import { withGatewayServiceOperationLock } from "../../daemon/service-operation-lock.js";
import { GatewayServiceDefinitionBackupReceiptSchema } from "../../daemon/service-stage.js";
import {
  resolveManagedGatewayServiceCommand,
  type GatewayServiceRestartResult,
} from "../../daemon/service-types.js";
import { GATEWAY_UPDATE_EXECUTOR_CONTRACT } from "../../daemon/service-update-authority.js";
import { resolveGatewayService } from "../../daemon/service.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  GIT_RELEASE_LAUNCHER,
  resolveGitReleaseLauncherForEntrypoint,
} from "../../infra/git-release-paths.js";
import { resolveRuntimeCompilerArgs } from "../../infra/runtime-worker-url.js";
import { resolveUpdateInstallRoot } from "../../infra/update-install-root.js";
import type { UpdateRecoveryFence } from "../../infra/update-run-recovery.js";
import { UPDATE_RUNNER_TIMEOUT_MS } from "../../infra/update-run-timeouts.js";
import type { UpdateRunResult } from "../../infra/update-runner-types.js";
import type { UpdateStepResult } from "../../infra/update-step-result.js";
import {
  CommandProcessCleanupError,
  hasCommandProcessCleanupError,
} from "../../process/exec-result.js";
import { runCommandWithTimeout, type CommandOptions } from "../../process/exec.js";
import { createNullWriter } from "../../shared/null-writer.js";
import type { DaemonActionResponse } from "../daemon-cli/response.js";
import type { GatewayRestartSnapshot } from "../daemon-cli/restart-health.types.js";
import { resolveNodeRunner, type UpdateCommandOptions } from "./shared.js";
import {
  requiresRetainedUpdateCommandOwner,
  withUpdateCommandExecutorChild,
  type UpdateCommandChildGrant,
} from "./update-command-executor.js";
import { oweServiceDefinitionRefresh } from "./update-command-owed.js";
import { UpdateCommandRecoveryPendingError } from "./update-command-recovery-error.js";
import { withRetainedUpdateServiceAuthority } from "./update-command-retained-service.js";
import type {
  OriginalManagedServiceRuntime,
  UpdateServiceDefinitionRecovery,
  UpdateServiceRestartParams,
} from "./update-command-service-context-types.js";
import {
  resolveUpdatedInstallCommandEnv,
  stripGatewayServiceMarkerEnv,
} from "./update-command-service-env.js";

export const DEFINITION_DENIAL = /\bSERVICE_DEFINITION_(?:SEALED|UNKNOWN):[^\n]*/;

/** The installed CLI observed failed health after accepting activation, not a refusal. */
export class GatewayRestartHealthError extends Error {
  override name = "GatewayRestartHealthError";
}

export function isPackageManagerUpdateMode(
  mode: UpdateRunResult["mode"],
): mode is "npm" | "pnpm" | "bun" {
  return mode === "npm" || mode === "pnpm" || mode === "bun";
}

/** Stage without activation; ordinary publication failures leave the definition refresh owed. */
export async function stageUpdatedInstallGatewayService(
  params: Pick<
    UpdateServiceRestartParams,
    "result" | "opts" | "serviceInstallEnv" | "gatewayPort" | "nodeRunner" | "invocationCwd"
  > & {
    serviceEnv: NodeJS.ProcessEnv;
    assertCurrent: () => void;
    onWarnings: (warnings: string[]) => void;
  },
  preserveDefinition: boolean,
): Promise<void> {
  const { assertCurrent, onWarnings } = params;
  try {
    const service = resolveGatewayService();
    const command = await service.readCommand(params.serviceEnv, { requireEffective: true });
    // A definition that names the launcher already starts the release the link selects.
    if (command?.programArguments.some((arg) => path.basename(arg) === GIT_RELEASE_LAUNCHER)) {
      return;
    }
    if (preserveDefinition || params.serviceInstallEnv === null) {
      throw new Error("The managed service definition cannot be rewritten.");
    }
    const managed = resolveManagedGatewayServiceCommand(command);
    if (!managed) {
      throw new Error("The managed service command is unavailable.");
    }
    // Use the install command's environment and planner, but publish through stage only.
    const env = stripGatewayServiceMarkerEnv(
      resolveUpdatedInstallCommandEnv({
        processEnv: params.serviceInstallEnv ?? params.serviceEnv,
        invocationCwd: params.invocationCwd,
      }),
    );
    const pin = await withDaemonRuntimePinMigration(env, () =>
      readDaemonRuntimePinForInstall({ kind: "gateway", env }, command, false),
    );
    const entrypoint = await resolveGatewayInstallEntrypoint(params.result.root);
    if (!entrypoint) {
      throw new Error("The updated Gateway entrypoint is unavailable.");
    }
    const executable = pin.pin?.path ?? params.nodeRunner ?? resolveNodeRunner();
    const plan = await buildGatewayInstallPlan({
      env,
      port: params.gatewayPort,
      runtime: pin.pin?.runtime ?? "node",
      runtimePath: executable,
      serviceCli: {
        executable,
        entrypoint: resolveGitReleaseLauncherForEntrypoint(entrypoint) ?? entrypoint,
      },
      existingCommand: command,
      existingEnvironment: managed.environment,
      existingEnvironmentValueSources: managed.environmentValueSources,
      warn: (warning) => onWarnings([warning]),
    });
    assertCurrent();
    await service.stage({
      ...plan,
      env,
      stdout: params.opts.json ? createNullWriter() : process.stdout,
      preserveAutoStart: true,
      runtimePinUpdate: { expected: pin, pin: pin.pin, requireDefinitionMatch: true },
      assertCurrent,
      warn: (warning) => onWarnings([warning]),
    });
    assertCurrent();
  } catch (error) {
    if (
      hasCommandProcessCleanupError(error) ||
      error instanceof UpdateCommandRecoveryPendingError
    ) {
      throw error;
    }
    assertCurrent();
    oweServiceDefinitionRefresh(
      params.opts.run,
      params.result,
      params.serviceEnv,
      assertCurrent,
      formatErrorMessage(error),
    );
  }
}

function formatCommandFailure(stdout: string, stderr: string): string {
  const error = safeParseJsonRecord(stdout)?.error;
  const diagnostics = `${stderr}\n${typeof error === "string" ? error : stdout}`;
  // Failed recovery can contain a nested writer denial; retain the outer failure.
  const detail =
    diagnostics.match(/\bUPDATE_NATIVE_AUTHORITY:[^\n]*/)?.[0] ??
    diagnostics.match(DEFINITION_DENIAL)?.[0] ??
    (typeof error === "string" ? error : stderr || stdout).trim();
  return detail ? detail.split("\n").slice(-3).join("\n") : "command returned a non-zero exit code";
}

async function runSettledGatewayCommand(argv: string[], options: CommandOptions) {
  const result = await runCommandWithTimeout(argv, {
    ...options,
    // The complete owned env must not regain selectors removed during capture.
    baseEnv: {},
    killProcessTree: true,
    requireProcessTreeExtinction: true,
  });
  if (result.cleanup === "forced" || result.cleanup === "uncertain") {
    throw new CommandProcessCleanupError();
  }
  return result;
}

/** Failure reports carry closed status and field names, never the child's output. */
function describeUnsupportedExecutorCheck(
  check: Awaited<ReturnType<typeof runSettledGatewayCommand>>,
  capability: Record<string, unknown> | undefined,
  requiredBindings: readonly string[],
): string | undefined {
  if (check.code !== 0 || check.termination !== "exit" || check.signal !== null || check.killed) {
    return `code=${check.code}, termination=${check.termination}${check.signal ? `, signal=${check.signal}` : ""}${check.killed ? ", killed=true" : ""}`;
  }
  // The child wrapper has joined the complete process tree before returning.
  // Graceful descendant settlement is not an unsupported target capability.
  if (check.cleanup !== "normal" && check.cleanup !== "cooperative") {
    return `cleanup=${check.cleanup ?? "unreported"}`;
  }
  if (check.stdoutTruncatedBytes || check.outputLimitExceeded) {
    return "output limit exceeded";
  }
  if (check.outputErrorStream) {
    return `${check.outputErrorStream} stream error`;
  }
  if (!capability) {
    return "output is not a JSON object";
  }
  if (capability.updateExecutor !== GATEWAY_UPDATE_EXECUTOR_CONTRACT) {
    return "unsupported updateExecutor";
  }
  const missing = requiredBindings.find((binding) => capability[binding] !== true);
  return missing ? `missing ${missing}` : undefined;
}

/** Probe the staged target before activation, retaining the original child owner. */
export async function isUpdatedInstallGatewayExecutorSupported(params: {
  root: string;
  env: NodeJS.ProcessEnv;
  executor: UpdateRecoveryFence;
  timeoutMs: number;
  nodeRunner?: string;
  signal?: AbortSignal;
  onDefinitionBackupCapability?: (supported: boolean) => void;
  onUnsupported?: (condition: string) => void;
  requireOriginalDefinitionBinding?: boolean;
}): Promise<boolean> {
  params.signal?.throwIfAborted();
  params.executor.assertCurrent();
  const requiresRetainedOwner = requiresRetainedUpdateCommandOwner(params.executor);
  const entrypoint = await resolveGatewayInstallEntrypoint(params.root);
  params.executor.assertCurrent();
  if (!entrypoint) {
    params.onUnsupported?.("missing Gateway entrypoint");
    return false;
  }
  const nodeRunner = params.nodeRunner ?? resolveNodeRunner();
  const invocation = resolveOpenClawCliInvocation({
    execPath: nodeRunner,
    entryPath: entrypoint,
    execArgv: resolveRuntimeCompilerArgs(nodeRunner),
    args: ["gateway", "install", "--update-executor", "check", "--json"],
  });
  const argv = [invocation.command, ...invocation.args];
  const check = await withUpdateCommandExecutorChild(
    params.executor,
    params.root,
    (_grant, bindChild) =>
      runSettledGatewayCommand(argv, {
        input: "",
        beforeInput: bindChild,
        cwd: params.root,
        env: { ...params.env, OPENCLAW_NO_RESPAWN: "1" },
        timeoutMs: params.timeoutMs,
        ...(params.signal ? { signal: params.signal } : {}),
        maxOutputBytes: 64 * 1024,
      }),
  );
  params.signal?.throwIfAborted();
  params.executor.assertCurrent();
  const capability = safeParseJsonRecord(check.stdout);
  const unsupported = describeUnsupportedExecutorCheck(check, capability, [
    "targetRootBinding",
    ...(params.requireOriginalDefinitionBinding
      ? ["originalDefinitionBinding", "originalRuntimePinBinding"]
      : []),
    ...(requiresRetainedOwner ? ["retainedOwnerBinding"] : []),
  ]);
  if (unsupported) {
    params.onUnsupported?.(unsupported);
  }
  params.onDefinitionBackupCapability?.(!unsupported && capability?.definitionBackup === true);
  return !unsupported;
}

// Loaded before package replacement: activation dependencies must stay eager.
// Candidate version/preservation guards reject older targets before repair, without retry.
export async function runUpdatedInstallGatewayCommand(
  params: {
    result: Partial<Pick<UpdateRunResult, "root" | "mode">>;
    opts: Pick<UpdateCommandOptions, "run">;
    invocationEnv: NodeJS.ProcessEnv;
    serviceEnv?: NodeJS.ProcessEnv;
    serviceInstallEnv?: NodeJS.ProcessEnv | null;
    nodeRunner?: string;
    gatewayPort?: number;
    timeoutMs?: number;
    invocationCwd?: string;
    signal?: AbortSignal;
    assertCurrent?: () => void;
    definitionRecovery?: UpdateServiceDefinitionRecovery;
    onWarnings?: (warnings: string[]) => void;
    /** Receives each completed probe or child phase with its measured wall time. */
    onTimedStep?: (step: UpdateStepResult) => void;
    onGatewayStartAttempted?: (action?: "install" | "restart") => void;
    onReadiness?: (health: GatewayRestartSnapshot | undefined) => void;
    originalManagedServiceRuntime?: OriginalManagedServiceRuntime;
  },
  action: "install" | "restart",
): Promise<"accepted" | "unverified"> {
  const run = params.opts.run;
  const executor = run?.executorFence;
  const assertCurrent = () => {
    run?.deadline?.signal.throwIfAborted();
    params.signal?.throwIfAborted();
    if (params.opts.run !== run || run?.executorFence !== executor) {
      throw new Error("Native command lost its original update executor.");
    }
    executor?.assertCurrent();
    params.assertCurrent?.();
  };
  assertCurrent();
  const installing = action === "install";
  const entrypoint = await resolveGatewayInstallEntrypoint(params.result.root);
  assertCurrent();
  if (!entrypoint) {
    throw new Error(
      `updated install entrypoint not found under ${params.result.root ?? "unknown"}`,
    );
  }
  // Update retries must not bypass the installer's backup and drift audit.
  const args = ["gateway", action, installing ? "--force" : "--preserve-definition"];
  if (installing && params.gatewayPort !== undefined) {
    args.push("--port", String(params.gatewayPort));
  }
  args.push("--json");
  const nodeRunner = params.nodeRunner ?? resolveNodeRunner();
  // The child manages this service from outside it. Captured Gateway markers
  // would misclassify recovery as an in-service restart and refuse native activation.
  const commandEnv = stripGatewayServiceMarkerEnv(
    resolveUpdatedInstallCommandEnv({
      processEnv: installing
        ? (params.serviceInstallEnv ?? params.invocationEnv)
        : params.invocationEnv,
      serviceEnv: installing ? undefined : params.serviceEnv,
      invocationCwd: params.invocationCwd,
    }),
  );
  if (executor) {
    commandEnv.OPENCLAW_NO_RESPAWN = "1";
  }
  assertCurrent();

  const installTimeoutMs = params.timeoutMs ?? UPDATE_RUNNER_TIMEOUT_MS;
  if (run && !executor) {
    throw new UpdateCommandRecoveryPendingError(
      "Native command requires its original update executor.",
    );
  }
  if (executor) {
    let definitionBackupSupported = false;
    let unsupported = "missing install root";
    const checkStartedAtMs = Date.now();
    if (
      !params.result.root ||
      !(await isUpdatedInstallGatewayExecutorSupported({
        root: params.result.root,
        env: commandEnv,
        executor,
        timeoutMs: installTimeoutMs,
        nodeRunner,
        signal: params.signal,
        onDefinitionBackupCapability: (supported) => {
          definitionBackupSupported = supported;
        },
        onUnsupported: (condition) => {
          unsupported = condition;
        },
        requireOriginalDefinitionBinding:
          installing && Boolean(params.originalManagedServiceRuntime),
      }))
    ) {
      if (installing && params.originalManagedServiceRuntime) {
        throw new Error(
          `Target cannot attest the original definition rewrite (executor check: ${unsupported}); original service compensation is required.`,
        );
      }
      throw new UpdateCommandRecoveryPendingError(
        `Target runtime cannot fence update-owned native commands (executor check: ${unsupported}).`,
      );
    }
    assertCurrent();
    params.onTimedStep?.({
      name: "managed-service-executor-check",
      command: "openclaw gateway install --update-executor check --json",
      cwd: params.result.root,
      durationMs: Math.max(0, Date.now() - checkStartedAtMs),
      exitCode: 0,
    });
    if (installing && params.definitionRecovery && !definitionBackupSupported) {
      params.definitionRecovery.preserved = true;
      const message =
        "The target installer cannot retain a service definition backup; the existing definition was preserved.";
      params.onWarnings?.([message]);
      throw new Error(`SERVICE_DEFINITION_UNKNOWN: ${message}`);
    }
  }

  if (installing && params.definitionRecovery) {
    params.definitionRecovery.unverified = true;
  }

  const runChild = async (
    grant?: UpdateCommandChildGrant,
    bindChild?: (pid: number, argv?: readonly string[]) => void,
  ) => {
    const invocation = resolveOpenClawCliInvocation({
      execPath: nodeRunner,
      entryPath: entrypoint,
      execArgv: resolveRuntimeCompilerArgs(nodeRunner),
      args: [...args, ...(grant ? ["--update-executor", "run"] : [])],
    });
    const argv = [invocation.command, ...invocation.args];
    params.onGatewayStartAttempted?.(action);
    return await runSettledGatewayCommand(argv, {
      ...(grant
        ? {
            input: JSON.stringify({
              executor: grant,
              action,
              ...(installing && params.originalManagedServiceRuntime
                ? {
                    originalDefinition: params.originalManagedServiceRuntime.definition.fingerprint,
                    originalRuntimePin:
                      params.originalManagedServiceRuntime.definition.runtimePin?.revision,
                  }
                : {}),
              targetRoot: resolveUpdateInstallRoot(params.result.root!),
            }),
            beforeInput: bindChild,
          }
        : {}),
      cwd: params.result.root,
      env: commandEnv,
      timeoutMs: run?.deadline?.remainingMs() ?? (installing ? installTimeoutMs : params.timeoutMs),
      ...(params.signal ? { signal: params.signal } : {}),
    });
  };
  const childStartedAtMs = Date.now();
  const res = executor
    ? await withUpdateCommandExecutorChild(executor, params.result.root!, runChild)
    : await runChild();
  assertCurrent();
  const exited = res.termination === "exit" && res.signal === null && !res.killed;
  const complete = !res.stdoutTruncatedBytes && !res.outputLimitExceeded && !res.outputErrorStream;
  if (exited && res.code === 0) {
    params.onTimedStep?.({
      name: `managed-service-${action}`,
      command: ["openclaw", ...args].join(" "),
      cwd: params.result.root ?? "",
      durationMs: Math.max(0, Date.now() - childStartedAtMs),
      exitCode: 0,
    });
  }
  // SAFETY: The admitted target owns this private response; result/identity gates below admit its facts.
  const response = (complete ? safeParseJsonRecord(res.stdout) : undefined) as
    | (Omit<DaemonActionResponse, "ok"> & { ok: unknown; rebind?: unknown })
    | undefined;
  if (installing && response) {
    const warnings = filterStringEntries(response.warnings);
    if (warnings.length) {
      params.onWarnings?.(warnings);
    }
    if (params.definitionRecovery) {
      const backup = GatewayServiceDefinitionBackupReceiptSchema.safeParse(
        response.definitionBackup,
      );
      const error = typeof response.error === "string" ? response.error : "";
      const recoveryFailed = error.includes("UPDATE_NATIVE_AUTHORITY:");
      if (backup.success && !recoveryFailed) {
        params.definitionRecovery.backup = backup.data;
        params.definitionRecovery.unverified = false;
      } else if (!recoveryFailed && DEFINITION_DENIAL.test(error)) {
        params.definitionRecovery.preserved = true;
        params.definitionRecovery.unverified = false;
      } else {
        params.onWarnings?.([
          "Service definition backup receipt could not be verified; retained recovery data must be inspected before rollback.",
        ]);
      }
    }
  }

  const original = params.originalManagedServiceRuntime;
  if (installing && original && exited && complete) {
    const receipt = asOptionalRecord(response?.rebind);
    if (
      receipt?.before === original.definition.fingerprint &&
      typeof receipt.after === "string" &&
      /^[a-f0-9]{64}$/.test(receipt.after) &&
      receipt.runtimePinBefore === original.definition.runtimePin?.revision &&
      typeof receipt.runtimePinAfter === "string" &&
      /^[a-f0-9]{64}$/.test(receipt.runtimePinAfter)
    ) {
      // A verified no-change receipt is not a cutover. In particular, a failed
      // pre-write admission must not restart the still-healthy retained service.
      if (
        receipt.mutated === true ||
        receipt.after !== receipt.before ||
        receipt.runtimePinAfter !== receipt.runtimePinBefore
      ) {
        original.definition.rebound = receipt.after;
        original.definition.reboundRuntimePin = receipt.runtimePinAfter;
      }
    } else {
      throw new Error(
        "Native install did not return its original-definition receipt; compensation must revalidate the unchanged original.",
      );
    }
  }
  if (exited && res.code === 0) {
    if (
      response?.action === action &&
      response.ok === true &&
      action === "restart" &&
      (response.result === "restarted" || response.result === "scheduled")
    ) {
      if (response.result === "restarted") {
        params.onReadiness?.(response.readiness);
      }
      return "accepted";
    }
    return "unverified";
  }
  const operation = installing ? "refresh" : action;
  const message = `updated install ${operation} failed: ${formatCommandFailure(res.stdout, res.stderr)} (${entrypoint})`;
  if (
    exited &&
    res.code === 1 &&
    action === "restart" &&
    response?.action === "restart" &&
    response.ok === false &&
    response.result === "restart-health-failed" &&
    typeof response.error === "string"
  ) {
    throw new GatewayRestartHealthError(message);
  }
  if (executor && message.includes("UPDATE_NATIVE_AUTHORITY:")) {
    throw new UpdateCommandRecoveryPendingError(message);
  }
  throw new Error(message);
}

/** Await inside the admitted executor. This restarts retained A using candidate code,
 * not A's older CLI. The caller owns compatibility/identity checks and later health. */
export async function restartRetainedUpdateGatewayService(params: {
  run: NonNullable<UpdateCommandOptions["run"]>;
  root: string;
  env: NodeJS.ProcessEnv;
  stdout: NodeJS.WritableStream;
  assertCurrent: () => void;
  revalidate: () => Promise<void>;
  onGatewayStartAttempted?: () => void;
  signal?: AbortSignal;
}): Promise<GatewayServiceRestartResult> {
  const env = { ...params.env };
  return await withRetainedUpdateServiceAuthority(params, async (assertCurrent) =>
    withGatewayServiceOperationLock(env, async (assertNative) => {
      await params.revalidate();
      assertNative();
      assertCurrent();
      return await resolveGatewayService().restart({
        stdout: params.stdout,
        env,
        beforeMutation: params.revalidate,
        onRestartAttempted: params.onGatewayStartAttempted,
        assertCurrent: () => {
          assertNative();
          assertCurrent();
        },
        preserveDefinition: true,
        preserveAutoStart: true,
        deadline: params.run.deadline,
      });
    }),
  );
}
