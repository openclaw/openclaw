import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import { isPidDefinitelyDead } from "../../shared/pid-alive.js";
import {
  isSameLiveProcess,
  readProcessTargetStartTime,
  terminateProcessTarget,
  type StopOutcome,
} from "./process-target-stop.js";
import type { ProcessExtinctionResult, ReleasedProcess } from "./types.js";
export type { StopOutcome } from "./process-target-stop.js";

/** Gateway startup loads this: host stop can report after an update replaced its chunk. */
export const loadSupervisorLogRuntime = createLazyRuntimeModule(
  () => import("./supervisor-log.runtime.js"),
);

const REAP_INTERVAL_MS = 5_000;

/** A process a command left running, pinned to its start time so a reused PID is never signalled. */
type AdoptedProcess = Omit<ReleasedProcess, "startTime"> & {
  scopeKey: string;
  startTime?: number | Promise<number | undefined>;
  onExit?: () => void;
  stopping?: Promise<StopOutcome>;
  stopOwner?: () => Promise<StopOutcome>;
  stopTarget?: () => Promise<StopOutcome>;
  retainsCustody?: () => boolean;
};

const state = resolveGlobalSingleton<{
  adopted: Set<AdoptedProcess>;
  reaping: Promise<void> | undefined;
  reaper: NodeJS.Timeout | undefined;
}>(Symbol.for("openclaw.adoptedProcesses"), () => ({
  adopted: new Set<AdoptedProcess>(),
  reaping: undefined,
  reaper: undefined,
}));

function settle(entry: AdoptedProcess): void {
  if (state.adopted.delete(entry)) {
    const onExit = entry.onExit;
    entry.onExit = undefined;
    onExit?.();
  }
  clearIdleReaper();
}

function clearIdleReaper(): void {
  if (state.adopted.size === 0 && state.reaper) {
    clearInterval(state.reaper);
    state.reaper = undefined;
  }
}

function reap(): Promise<void> {
  return (state.reaping ??= (async () => {
    for (const entry of state.adopted) {
      if (!entry.stopping && (await isSameLiveProcess(entry)) === false && !entry.stopping) {
        settle(entry);
      }
    }
  })().finally(() => {
    state.reaping = undefined;
  }));
}

function stopEntry(entry: AdoptedProcess): Promise<StopOutcome> {
  return (entry.stopping ??= (
    entry.stopTarget ? entry.stopTarget() : terminateProcessTarget(entry)
  ).then((outcome) => {
    if (outcome.status === "stopped") {
      settle(entry);
    } else {
      // Keep the record: the process may still run. A later stop can retry.
      entry.stopping = undefined;
    }
    return outcome;
  }));
}

/**
 * Take custody of a handed-off process: it is reaped when it exits and stopped on
 * request, session reset, or host stop. Undefined when it already exited.
 */
export function adoptReleasedProcess(
  scopeKey: string,
  survivor: ReleasedProcess,
  onExit: () => void,
  owner?: {
    readonly active: boolean;
    stop: () => Promise<StopOutcome>;
    stopTarget: (target: ReleasedProcess) => Promise<StopOutcome>;
    extinction: Promise<ProcessExtinctionResult>;
  },
): { stop: () => Promise<StopOutcome> } | undefined {
  const startTime = owner ? survivor.startTime : readProcessTargetStartTime(survivor.pid);
  if (!owner && startTime === undefined && isPidDefinitelyDead(survivor.pid)) {
    return undefined;
  }
  // Publish custody before Linux birth I/O settles; shutdown and Stop join the same capture.
  // An already-exited Linux survivor may remain visible until the next reap confirms it.
  const entry: AdoptedProcess = Object.assign({}, survivor, {
    scopeKey,
    startTime,
    onExit,
    stopOwner: owner?.stop,
    stopTarget: owner ? () => owner.stopTarget(survivor) : undefined,
    retainsCustody: owner ? () => owner.active : undefined,
  });
  state.adopted.add(entry);
  void owner?.extinction.then(
    (result) => {
      if (!result || result.status === "confirmed") {
        settle(entry);
      }
    },
    () => {},
  );
  state.reaper ??= setInterval(() => {
    void reap();
  }, REAP_INTERVAL_MS);
  state.reaper.unref();
  return { stop: () => stopEntry(entry) };
}

/** A one-shot run ends: its processes keep running without OpenClaw. */
export async function forgetReleasedProcesses(scopeKey: string): Promise<ReleasedProcess[]> {
  const handedOff: ReleasedProcess[] = [];
  for (const entry of state.adopted) {
    if (
      entry.scopeKey === scopeKey &&
      !entry.retainsCustody?.() &&
      !entry.stopping &&
      (await isSameLiveProcess(entry)) !== false &&
      !entry.stopping &&
      state.adopted.delete(entry)
    ) {
      handedOff.push(
        entry.command === undefined
          ? { pid: entry.pid }
          : { pid: entry.pid, command: entry.command },
      );
    }
  }
  clearIdleReaper();
  return handedOff;
}

/** Host stop: stop every adopted process and report those whose exit could not be confirmed. */
export async function stopReleasedProcesses(): Promise<void> {
  const entries = [...state.adopted];
  const outcomes = await Promise.all(
    entries.map((entry) => (entry.stopOwner ? entry.stopOwner() : stopEntry(entry))),
  );
  const unconfirmed = entries.flatMap((entry, index) => {
    const outcome = outcomes[index]!;
    return outcome.status === "uncertain" ? [`pid ${entry.pid} (${outcome.reason})`] : [];
  });
  if (unconfirmed.length > 0) {
    // The records stay; a later stop retries them.
    const { warnProcessSupervisorFailure } = await loadSupervisorLogRuntime();
    warnProcessSupervisorFailure(
      `Could not confirm that these processes stopped: ${unconfirmed.join(", ")}`,
    );
  }
}
