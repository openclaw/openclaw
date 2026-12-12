import { resolveRuntimeScriptPosition } from "../../daemon/runtime-binary.js";
import { resolveExecutablePath } from "../../infra/executable-path.js";
import {
  resolveWindowsExecutablePath,
  resolveWindowsSpawnProgramCandidate,
} from "../../plugin-sdk/windows-spawn.js";

export function resolveCliExecutionInvocation(input: {
  command: string;
  cwd: string;
  env: Record<string, string>;
}): { command: string; leadingArgv: readonly string[] } {
  const executable =
    process.platform === "win32"
      ? resolveWindowsExecutablePath(input.command, input.env, input.cwd)
      : input.command;
  const command = resolveExecutablePath(executable, { cwd: input.cwd, env: input.env });
  if (!command) {
    throw new Error(`CLI backend executable could not be resolved: ${input.command}`);
  }
  if (process.platform !== "win32") {
    return { command, leadingArgv: [] };
  }
  const program = resolveWindowsSpawnProgramCandidate({ command, env: input.env });
  return {
    command:
      program.resolution === "node-entrypoint"
        ? resolveWindowsExecutablePath("node", input.env, input.cwd)
        : program.command,
    leadingArgv: program.leadingArgv,
  };
}

export function resolveCliValidationLeadingArgv(input: {
  command: string;
  leadingArgv: readonly string[];
  args: readonly string[];
}): readonly string[] {
  if (input.leadingArgv.length > 0) {
    return input.leadingArgv;
  }
  const argv = [input.command, ...input.args];
  const { position } = resolveRuntimeScriptPosition(argv);
  return typeof position === "number" ? argv.slice(1, position + 1) : input.leadingArgv;
}
