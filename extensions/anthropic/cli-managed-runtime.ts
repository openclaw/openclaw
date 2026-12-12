import type { CliBackendPlugin } from "openclaw/plugin-sdk/cli-backend";
import { runCommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";
import { parseClaudeCodeVersion } from "./cli-shared.js";

export const assertClaudeManagedRuntimeSupported: NonNullable<
  CliBackendPlugin["validateExecution"]
> = async ({ command, leadingArgv, args, cwd, env, abortSignal }) => {
  const script =
    leadingArgv.length === 0 && /(?:^|[\\/])node(?:\.exe)?$/iu.test(command)
      ? args?.[0]
      : undefined;
  const configuredEntrypoint = script && !script.startsWith("-") ? [script] : [];
  let version: string | undefined;
  try {
    const result = await runCommandWithTimeout(
      [command, ...leadingArgv, ...configuredEntrypoint, "--version"],
      {
        cwd,
        preparedEnv: env,
        signal: abortSignal,
        timeoutMs: 5_000,
        killProcessTree: true,
        maxOutputBytes: { stdout: 1_024, stderr: 1_024 },
        terminateOnOutputLimit: true,
      },
    );
    if (result.code === 0 && !result.outputLimitExceeded) {
      const reportedVersion = parseClaudeCodeVersion(result.stdout);
      if (reportedVersion && result.stdout.trim() === `${reportedVersion} (Claude Code)`) {
        version = reportedVersion;
      }
    }
  } catch {
    abortSignal?.throwIfAborted();
  }
  const [major, minor, patch] = version?.split(".").map(Number) ?? [];
  if (
    major !== undefined &&
    minor !== undefined &&
    patch !== undefined &&
    (major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 299))))
  ) {
    return;
  }
  throw new Error(
    `OpenClaw requires Claude Code 2.1.299 or newer for managed input${version ? `; found ${version}` : "; the installed version could not be verified"}. Run claude update on the execution host.`,
  );
};
