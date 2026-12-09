import { randomUUID } from "node:crypto";
import { resolveShellCommandLaunch } from "../infra/node-shell.js";
import {
  appendCapturedOutput,
  appendPreservedOutputLines,
  createCapturedOutputBuffers,
  finalizeCapturedOutput,
  flushPreservedOutputLine,
  preservedOutputLineLimits,
  resolveMaxOutputBytes,
  type CommandOutputStream,
} from "../process/exec-output.js";
import { TIMEOUT_EXIT_CODE, type SpawnResult } from "../process/exec-result.js";
import {
  resolveCommandEnv,
  resolveCommandProcessSignal,
  retainCommandProcessCleanup,
} from "../process/exec-spawn.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { getSpawnBroker } from "../process/spawn-broker/context-state.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { isCronCommandActionCriticalLine } from "./command-output-summary.js";
import type { CronJob } from "./types.js";

export async function runCronCommandProcess(
  payload: Extract<CronJob["payload"], { kind: "command" }>,
  deadlines: { timeoutMs: number; noOutputTimeoutMs?: number },
  abortSignal?: AbortSignal,
): Promise<SpawnResult> {
  const { argv, windowsVerbatimArguments } = resolveShellCommandLaunch(payload.argv);
  const { cwd, env, input, outputMaxBytes } = payload;
  if (process.platform !== "linux" || getSpawnBroker()) {
    return runCommandWithTimeout(argv, {
      ...deadlines,
      cwd,
      env,
      input,
      windowsVerbatimArguments,
      maxOutputBytes: outputMaxBytes,
      preserveOutputLine: isCronCommandActionCriticalLine,
      signal: abortSignal,
      killProcessTree: true,
    });
  }

  const signal = resolveCommandProcessSignal(abortSignal);
  if (signal?.aborted) {
    return {
      code: null,
      signal: null,
      killed: false,
      termination: "signal",
      stdout: "",
      stderr: "",
    };
  }
  const captures = { stdout: createCapturedOutputBuffers(), stderr: createCapturedOutputBuffers() };
  const maxBytes = resolveMaxOutputBytes(outputMaxBytes, "stdout");
  const lines = {
    preserveOutputLine: isCronCommandActionCriticalLine,
    ...preservedOutputLineLimits(maxBytes),
  };
  const append = (stream: CommandOutputStream, chunk: Buffer) => {
    const capture = captures[stream];
    appendPreservedOutputLines({ ...lines, stream, capture, chunk });
    appendCapturedOutput(capture, chunk, maxBytes, "tail");
  };
  const finish = (stream: CommandOutputStream) => {
    const capture = captures[stream];
    flushPreservedOutputLine({ ...lines, stream, capture });
    return finalizeCapturedOutput(capture, "tail").toString("utf8");
  };

  const supervisor = getProcessSupervisor();
  const scopeKey = `cron-command:${randomUUID()}`;
  const close = supervisor.acquireScopeCleanup(scopeKey, { processTree: "required-all" });
  const cancel = () => supervisor.cancelScope(scopeKey);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const run = await supervisor.spawn({
      ...deadlines,
      mode: "child",
      scopeKey,
      terminateOnHostLoss: true,
      argv,
      cwd,
      env: resolveCommandEnv({ argv, env }),
      exactEnv: true,
      input,
      stdinMode: input === undefined ? "inherit" : "pipe-closed",
      captureOutput: false,
      onStdoutRaw: (chunk) => append("stdout", chunk),
      onStderrRaw: (chunk) => append("stderr", chunk),
    });
    const exit = await run.wait();
    let termination: SpawnResult["termination"] = exit.reason === "exit" ? "exit" : "signal";
    if (exit.timedOut) {
      termination = exit.noOutputTimedOut ? "no-output-timeout" : "timeout";
    }
    return {
      code: exit.timedOut && !exit.exitCode ? TIMEOUT_EXIT_CODE : exit.exitCode,
      signal: typeof exit.exitSignal === "string" ? exit.exitSignal : null,
      termination,
      killed: exit.reason !== "exit" && exit.reason !== "signal",
      stdout: finish("stdout"),
      stderr: finish("stderr"),
      stdoutTruncatedBytes: captures.stdout.truncatedBytes,
      stderrTruncatedBytes: captures.stderr.truncatedBytes,
      preservedStdoutLines: captures.stdout.preservedLines,
      preservedStderrLines: captures.stderr.preservedLines,
    };
  } finally {
    signal?.removeEventListener("abort", cancel);
    retainCommandProcessCleanup(close());
  }
}
