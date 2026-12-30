import { closeSync, openSync } from "node:fs";
import { runWithSignalExitAbort } from "../cli/signal-exit-barrier.js";
import { readCommandProcessCleanup } from "../process/exec-result.js";
import type { AttachedCommandOptions } from "../process/exec-runner.js";
import { resolveCommandProcessSignal } from "../process/exec-spawn.js";
import { runCommandWithTimeout, type CommandOptions, type SpawnResult } from "../process/exec.js";
import { getSpawnBroker } from "../process/spawn-broker/context-state.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";

function canPrompt(): boolean {
  const ownsCommandSession = resolveCommandProcessSignal() !== undefined || getSpawnBroker();
  if (ownsCommandSession) {
    return false;
  }
  try {
    closeSync(openSync("/dev/tty", "r"));
    return true;
  } catch {
    return false;
  }
}

export async function runInstallCommand(
  argv: string[],
  { mayPrompt, ...options }: CommandOptions & { mayPrompt?: boolean },
): Promise<SpawnResult> {
  const attached = process.platform === "win32" || (mayPrompt && canPrompt());
  return await runWithSignalExitAbort({ hangup: true }, async (stop) => {
    const result = await runCommandWithTimeout(argv, {
      ...options,
      signal: AbortSignal.any(
        [stop, options.signal, getAsyncWorkSignal()].filter((signal) => signal !== undefined),
      ),
      ...(attached
        ? ({ killAttachedProcessTree: true } satisfies AttachedCommandOptions)
        : { killProcessTree: true, joinBrokerCleanup: getSpawnBroker() ? true : undefined }),
    });
    // A stop during spawn returns early; npm may still write until its cleanup ends.
    const cleanup = await readCommandProcessCleanup(result);
    return cleanup ? { ...result, cleanup } : result;
  });
}
