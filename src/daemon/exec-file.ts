import { extractErrorCode } from "../infra/errors.js";
import {
  CommandProcessCleanupError,
  createSanitizedCommandError,
  hasCommandProcessCleanupError,
} from "../process/exec-result.js";
import { runCommandWithTimeout, type SpawnResult } from "../process/exec.js";
import { withChildProcessOperation } from "../process/spawn-diagnostics.js";
import { resolveServiceManagerEnv } from "./service-process-env.js";
import {
  assertGatewayServiceUpdateCurrent,
  getGatewayServiceUpdateNativeCommand,
  GatewayServiceAuthorityError,
} from "./service-update-authority.js";

export type ExecResult = Pick<SpawnResult, "stdout" | "stderr" | "stdoutTruncatedBytes"> & {
  code: number;
  termination: SpawnResult["termination"] | "error";
  errorCode?: string;
};

export async function execFileUtf8(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeout?: number;
    killSignal?: NodeJS.Signals | number;
    beforeEffect?: () => void;
  } = {},
): Promise<ExecResult> {
  const scopedNative = getGatewayServiceUpdateNativeCommand();
  const scoped = scopedNative ? true : assertGatewayServiceUpdateCurrent();
  let effectFailure: { error: unknown } | undefined;
  const beforeEffect = options.beforeEffect
    ? () => {
        try {
          options.beforeEffect?.();
        } catch (error) {
          effectFailure = { error };
          throw error;
        }
      }
    : undefined;
  try {
    beforeEffect?.();
    const runNative = scopedNative ?? runCommandWithTimeout;
    const { stdout, stderr, stdoutTruncatedBytes, code, termination, signal, cleanup } =
      await withChildProcessOperation("service.manager", () =>
        runNative([command, ...args], {
          baseEnv: resolveServiceManagerEnv(options.env),
          cwd: options.cwd ?? (process.platform === "win32" ? undefined : "/"),
          killSignal: options.killSignal,
          maxOutputBytes: 1024 * 1024,
          timeoutMs: options.timeout,
          ...(scopedNative && beforeEffect ? { beforeInput: beforeEffect } : {}),
        }),
      );
    if (scoped && cleanup === "uncertain") {
      throw new CommandProcessCleanupError();
    }
    if (!scopedNative) {
      assertGatewayServiceUpdateCurrent();
    }
    const diagnostic =
      termination === "exit"
        ? ""
        : createSanitizedCommandError({
            timedOut: termination === "timeout" || termination === "no-output-timeout",
            isTerminated: true,
            signal,
          }).message;
    return {
      stdout,
      stderr: [stderr, diagnostic].filter(Boolean).join("\n"),
      code: termination === "exit" ? (code ?? 1) : code || 1,
      termination,
      ...(stdoutTruncatedBytes && stdoutTruncatedBytes > 0 ? { stdoutTruncatedBytes } : {}),
    };
  } catch (error) {
    if (error instanceof GatewayServiceAuthorityError || hasCommandProcessCleanupError(error)) {
      throw error;
    }
    if (effectFailure) {
      throw effectFailure.error;
    }
    const message = error instanceof Error ? error.message : String(error);
    const errorCode = extractErrorCode(error);
    return { stdout: "", stderr: message, code: 1, termination: "error", errorCode };
  }
}
