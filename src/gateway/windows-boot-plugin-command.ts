import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { resolveMaxOutputBytes } from "../process/exec-output.js";
import type { SpawnResult } from "../process/exec-result.js";
import {
  resolveCommandEnv,
  resolveCommandProcessSignal,
  withCommandProcessScope,
} from "../process/exec-spawn.js";
import { GRACEFUL_CANCEL_TIMEOUT_MS } from "../process/supervisor/cancellation-policy.js";
import type { ManagedRun } from "../process/supervisor/types.js";

/** Only this same-release boot child owns its stdin. Ordinary CLI EOF is not a stop. */
export function withBootPluginCommandStop<T>(
  input: NodeJS.ReadableStream,
  run: () => Promise<T>,
): Promise<T> {
  return withCommandProcessScope(async (stop) => {
    input.once("end", stop).resume();
    try {
      return await run();
    } finally {
      input.off("end", stop).pause();
    }
  });
}

export async function runWindowsBootPluginCommand(
  argv: string[],
  options: { cwd: string; baseEnv: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<Pick<SpawnResult, "code" | "stdout" | "stderr" | "termination">> {
  const { getProcessSupervisor } = await import("../process/supervisor/index.js");
  const supervisor = getProcessSupervisor();
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = resolveCommandProcessSignal(deadline) ?? deadline;
  signal.throwIfAborted();
  const runId = randomUUID();
  let run: ManagedRun | undefined;
  let force: NodeJS.Timeout | undefined;
  using _ = addAbortListener(signal, () => {
    // EOF reaches the maintenance action through CLI respawns. Do not abort its record writer.
    run?.stdin?.end();
    force = setTimeout(
      () => supervisor.cancel(runId, "overall-timeout"),
      GRACEFUL_CANCEL_TIMEOUT_MS,
    );
  });
  try {
    run = await supervisor.spawn({
      mode: "child",
      argv,
      runId,
      cwd: options.cwd,
      env: resolveCommandEnv({ argv, baseEnv: options.baseEnv }),
      exactEnv: true,
      // A descendant must be able to open inherited stdin while the CLI is waiting for EOF.
      stdinMode: "overlapped",
      maxCapturedOutputChars: resolveMaxOutputBytes(undefined, "stdout"),
    });
    if (signal.aborted) {
      run.stdin?.end();
    }
    const result = await run.wait().finally(async () => {
      // A launcher exiting does not establish that its installer descendants are gone.
      const extinction = await run?.waitForExtinction?.();
      if (signal.aborted && extinction?.status === "uncertain") {
        throw new Error("Windows boot plugin cleanup was not confirmed: " + extinction.reason);
      }
    });
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      code: result.exitCode,
      termination: signal.aborted || result.reason !== "exit" ? "signal" : "exit",
    };
  } finally {
    clearTimeout(force);
  }
}
