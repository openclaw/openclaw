import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { resolveMaxOutputBytes } from "../process/exec-output.js";
import type { SpawnResult } from "../process/exec-result.js";
import { resolveCommandEnv, resolveCommandProcessSignal } from "../process/exec-spawn.js";
import { GRACEFUL_CANCEL_TIMEOUT_MS } from "../process/supervisor/cancellation-policy.js";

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
  const started = supervisor.spawn({
    mode: "child",
    argv,
    runId,
    cwd: options.cwd,
    env: resolveCommandEnv({ argv, baseEnv: options.baseEnv }),
    exactEnv: true,
    stdinMode: "overlapped",
    maxCapturedOutputChars: resolveMaxOutputBytes(undefined, "stdout"),
  });
  let force: NodeJS.Timeout | undefined;
  using _ = addAbortListener(signal, () => {
    void started.then(
      (run) => run.stdin?.end(),
      () => {},
    );
    force = setTimeout(
      () => supervisor.cancel(runId, "overall-timeout"),
      resolveTimeoutMs("process.graceful-cancel", GRACEFUL_CANCEL_TIMEOUT_MS),
    );
  });
  try {
    const run = await started;
    const [exit, cleanup] = await Promise.allSettled([run.wait(), run.waitForExtinction?.()]);
    if (cleanup.status === "rejected") {
      throw cleanup.reason;
    }
    if (signal.aborted && cleanup.value?.status === "uncertain") {
      throw new Error("Windows boot plugin cleanup was not confirmed: " + cleanup.value.reason);
    }
    if (exit.status === "rejected") {
      throw exit.reason;
    }
    const result = exit.value;
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      code: result.exitCode,
      termination: result.reason === "exit" && !signal.aborted ? "exit" : "signal",
    };
  } finally {
    clearTimeout(force);
  }
}
