import { formatErrorMessage } from "../infra/errors.js";
import { runCommandWithTimeout } from "../process/exec.js";

export type PluginCommandRunResult = {
  code: number;
  stdout: string;
  stderr: string;
  launchErrorCode?: string;
  timedOut?: boolean;
};

export type PluginCommandRunOptions = {
  argv: string[];
  signal?: AbortSignal;
  timeoutMs: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
};

export async function runPluginCommandWithTimeout(
  options: PluginCommandRunOptions,
): Promise<PluginCommandRunResult> {
  const [command] = options.argv;
  if (!command) {
    return { code: 1, stdout: "", stderr: "command is required" };
  }

  try {
    const result = await runCommandWithTimeout(options.argv, {
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      cwd: options.cwd,
      env: options.env,
    });
    options.signal?.throwIfAborted();
    const timedOut = result.termination === "timeout" || result.termination === "no-output-timeout";
    return {
      code: result.code ?? 1,
      ...(timedOut ? { timedOut: true } : {}),
      stdout: result.stdout,
      stderr: timedOut
        ? result.stderr || `command timed out after ${options.timeoutMs}ms`
        : result.stderr,
    };
  } catch (error) {
    options.signal?.throwIfAborted();
    return {
      code: 1,
      stdout: "",
      stderr: formatErrorMessage(error),
      ...(error instanceof Error && "code" in error && typeof error.code === "string"
        ? { launchErrorCode: error.code }
        : {}),
    };
  }
}
