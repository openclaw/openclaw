import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("worker/startup");

/** Raw phase boundaries, with only process and turn identifiers for cross-host attribution. */
export function logWorkerStartupPhase(
  phase: string,
  identity: { turnId?: string; runId?: string; childPid?: number } = {},
) {
  log.raw(
    `worker-startup ${JSON.stringify({
      phase,
      atMs: Date.now(),
      pid: process.pid,
      ppid: process.ppid,
      ...identity,
    })}`,
  );
}
