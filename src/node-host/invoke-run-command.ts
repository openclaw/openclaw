import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import fs from "node:fs";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { prependShellPath } from "../infra/login-shell-path-carrier.js";
import { resolveShellCommandLaunch } from "../infra/node-shell.js";
import { carryShellScript } from "../infra/shell-script-carrier.js";
import {
  appendCapturedOutput,
  createCapturedOutputBuffers,
  finalizeCapturedOutput,
} from "../process/exec-output.js";
import { resolveCommandEnv, runCommandWithTimeout } from "../process/exec.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import type { RunResult } from "./invoke-types.js";

const OUTPUT_CAP = 200_000;

export function carriesLoginPath(argv: string[], env?: NodeJS.ProcessEnv): boolean {
  return argv.length === 3 && argv[0] === "/bin/sh" && argv[1] === "-lc" && Boolean(env?.PATH);
}

function clarifyNodeExecCwdSpawnError(
  error: NodeJS.ErrnoException,
  cwd: string | undefined,
): string {
  const message = error.message;
  if (!cwd || (error.code && error.code !== "ENOENT" && error.code !== "ENOTDIR")) {
    return message;
  }
  let reason: "does not exist" | "is not a directory";
  try {
    const stats = fs.statSync(cwd);
    if (stats.isDirectory()) {
      return message;
    }
    reason = "is not a directory";
  } catch (statError) {
    // SAFETY: statSync reports filesystem failures as Node errno exceptions.
    const statCode = (statError as NodeJS.ErrnoException).code;
    if (statCode !== "ENOENT" && statCode !== "ENOTDIR") {
      return message;
    }
    reason =
      statCode === "ENOTDIR" || error.code === "ENOTDIR" ? "is not a directory" : "does not exist";
  }
  return `node exec working directory ${reason} on the node host: ${cwd} (os reported: ${message})`;
}

export async function runCommand(
  argv: string[],
  cwd: string | undefined,
  env: Record<string, string> | undefined,
  timeoutMs: number | undefined,
  signal?: AbortSignal,
  assertCurrent?: () => void,
  pty = false,
  binding?: { index: number; fish: boolean } | { windowsExecutable: string },
): Promise<RunResult> {
  assertCurrent?.();
  try {
    const launch = resolveShellCommandLaunch(argv);
    if (binding && "windowsExecutable" in binding) {
      launch.argv = [binding.windowsExecutable, ...launch.argv.slice(1)];
    } else if (binding && cwd) {
      launch.argv = [...argv];
      const { index, fish } = binding;
      const dispatch = carriesLoginPath(argv, env) ? "command" : "builtin";
      const directory = fish ? quoteCliArg(cwd.replaceAll("\\", "\\\\")) : quoteCliArg(cwd);
      const check = `${dispatch} test . -ef ${directory}`;
      const stop = `${dispatch} echo 'Shell startup changed the approved directory. Run directly in the approved directory.' >&2; exit 126`;
      launch.argv[index] = fish
        ? `${check}; or begin; ${stop}; end; ${argv[index]}`
        : `${check} || { ${stop}; }; ${argv[index]}`;
    }
    const servicePath = env?.PATH;
    let childEnv: NodeJS.ProcessEnv | undefined = env;
    const [shell, flag, script] = launch.argv;
    if (argv.length === 3 && shell === "/bin/sh" && (flag === "-lc" || flag === "-c") && script) {
      const shellEnv: NodeJS.ProcessEnv = { ...(env ?? process.env) };
      const carried =
        servicePath && carriesLoginPath(argv, env)
          ? prependShellPath(script, shellEnv, servicePath)
          : script;
      launch.argv = [shell, flag, carryShellScript(shell, carried, shellEnv)];
      childEnv = shellEnv;
    }
    if (pty && process.platform === "linux") {
      const supervisor = getProcessSupervisor();
      const runId = randomUUID();
      const output = createCapturedOutputBuffers();
      signal?.throwIfAborted();
      using _ = signal ? addAbortListener(signal, () => supervisor.cancel(runId)) : undefined;
      const run = await supervisor.spawn({
        mode: "pty",
        argv: launch.argv,
        executionIntent: "agent-tool",
        runId,
        cwd,
        env: resolveCommandEnv({ argv: launch.argv, baseEnv: childEnv }),
        beforeSpawn: assertCurrent,
        timeoutMs,
        captureOutput: false,
        onStdout: (chunk) => appendCapturedOutput(output, chunk, OUTPUT_CAP, "head"),
      });
      try {
        run.stdin?.end();
      } catch (error) {
        run.cancel();
        await run.wait();
        throw error;
      }
      const exit = await run.wait();
      return {
        pty: true,
        exitCode: exit.reason === "exit" ? (exit.exitCode ?? undefined) : undefined,
        timedOut: exit.timedOut,
        success: exit.reason === "exit" && exit.exitCode === 0,
        stdout: finalizeCapturedOutput(output, "head").toString("utf8"),
        stderr: "",
        error: exit.exitSignal ? `Command terminated by signal ${exit.exitSignal}` : null,
        truncated: output.truncatedBytes > 0,
      };
    }
    const result = await runCommandWithTimeout(launch.argv, {
      executionIntent: "agent-tool",
      ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      baseEnv: childEnv,
      cwd,
      killProcessTree: true,
      maxCombinedOutputBytes: OUTPUT_CAP,
      maxOutputBytes: OUTPUT_CAP,
      outputCapture: "head",
      input: Buffer.alloc(0),
      signal,
      timeoutMs: timeoutMs && timeoutMs > 0 ? timeoutMs : undefined,
    });
    const timedOut = result.termination === "timeout";
    const exitCode = result.code ?? undefined;
    return {
      exitCode,
      timedOut,
      success: exitCode === 0 && !timedOut,
      stdout: result.stdout,
      stderr: result.stderr,
      error:
        result.termination === "signal" && result.signal
          ? `Command terminated by signal ${result.signal}`
          : null,
      truncated: Boolean(result.stdoutTruncatedBytes || result.stderrTruncatedBytes),
    };
  } catch (err) {
    return {
      exitCode: undefined,
      timedOut: false,
      success: false,
      stdout: "",
      stderr: "",
      // SAFETY: the command runner rejects with an Error; errno fields are optional.
      error: clarifyNodeExecCwdSpawnError(err as NodeJS.ErrnoException, cwd),
      truncated: false,
    };
  }
}
