import { stripVTControlCharacters } from "node:util";
import { resolveOpenClawCliInvocation } from "../../../cli-invocation.mjs";
import { resolveRuntimeCompilerArgs } from "../../infra/runtime-worker-url.js";
import { runExec, type RunExecOptions } from "../../process/exec.js";

export async function readUpdateTargetCliOptions(
  params: { nodeRunner: string; entryPath: string; command: "doctor" | "update" },
  options: RunExecOptions,
): Promise<Set<string>> {
  const invocation = resolveOpenClawCliInvocation({
    execPath: params.nodeRunner,
    entryPath: params.entryPath,
    execArgv: resolveRuntimeCompilerArgs(params.nodeRunner),
    args: [params.command, "--help"],
  });
  const { stdout } = await runExec(invocation.command, invocation.args, {
    ...options,
    logOutput: false,
  });
  return new Set(
    Array.from(
      stripVTControlCharacters(stdout).matchAll(/^[\t ]*--[a-z][a-z-]*(?:[\t ]|$)/gm),
      (match) => match[0].trim(),
    ),
  );
}
